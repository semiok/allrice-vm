import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PersonVmError } from './contract.ts';
import {
  DiskPoolBudgetExceeded,
  DiskPoolForegroundDeferred,
} from './disk-pool-platform.ts';
import {
  missing,
  publishDiskPoolRecord,
  syncDiskPoolDirectory,
} from './disk-pool-ledger.ts';

export type PublicImageCache = Readonly<{
  directory: string;
  manifestSha256: string;
  sourceOwner?: 'root';
}>;
/** fstat metadata for a single directory in a seeded private OCI cache,
 * captured via O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK after final
 * fsync and before disk unmount. */
export type PublicImageCacheSeedDirectory = Readonly<{
  relPath: string;
  dev: string;
  ino: string;
  ctimeNs: string;
  uid: number;
  mode: number;
}>;
/** fstat metadata for a single file in a seeded private OCI cache, captured
 * from the same O_RDONLY | O_NOFOLLOW | O_NONBLOCK fd after 100% full SHA-256
 * verification and final fsync, before disk unmount. */
export type PublicImageCacheSeedFile = Readonly<{
  relPath: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  uid: number;
  mode: number;
  sha256: string;
}>;
/** Bound OCI cache seed receipt (Cold-Start Wave 2 PR6).
 *
 * Approval basis: User explicit approval on 2026-12-10 ("A / 干都干了，那就干到底")
 * following Wave 1 (61b8b4a9) real-Dev benchmark where `cacheVerify` averaged
 * 5,864 ms (P50 5,798 ms, n=10, > 2 s threshold) despite the 2 MiB read-buffer
 * experiment.
 *
 * Residual risk (Opus PR6 condition 6): If offline ciphertext blocks or
 * underlying storage suffer silent bit rot or offline raw-block tampering that
 * does not alter filesystem metadata (dev/ino/size/mtimeNs/ctimeNs/uid/mode/
 * nlink), the fstat receipt cannot detect it; only full SHA-256 recomputation
 * can detect silent block-level corruption. Any receipt absence, schema/seal
 * mismatch, tree entry difference, metadata deviation, hard link, symlink, or
 * open error fails closed by automatically falling back to full SHA-256
 * verification while recording the fallback reason and counters. */
export type PublicImageCacheSeed = Readonly<{
  version: 1;
  image: string;
  manifestSha256: string;
  root: PublicImageCacheSeedDirectory;
  directories: readonly PublicImageCacheSeedDirectory[];
  files: readonly PublicImageCacheSeedFile[];
}>;
export type PublicImageCacheVerifyFallbackReason =
  | 'missing-receipt'
  | 'invalid-receipt'
  | 'seal-mismatch'
  | 'root-mismatch'
  | 'entry-set-mismatch'
  | 'directory-mismatch'
  | 'file-open-failed'
  | 'file-stat-mismatch'
  | 'file-nlink-invalid'
  | 'file-sha256-mismatch';
export type PublicImageCacheVerifyResult = Readonly<
  | {
      cacheReceipt: 'hit';
      verifiedFiles: number;
      verifiedDirectories: number;
    }
  | {
      cacheReceipt: 'fallback-full';
      reason: PublicImageCacheVerifyFallbackReason;
      verifiedFiles: number;
    }
>;
export type PublicImageCacheReceiptAttempt = Readonly<
  | {
      ok: true;
      verifiedFiles: number;
      verifiedDirectories: number;
    }
  | {
      ok: false;
      reason: PublicImageCacheVerifyFallbackReason;
    }
>;
export type PublicImageCacheReceiptStats = Readonly<{
  hitCount: number;
  fallbackCount: number;
  fallbackByReason: Readonly<
    Partial<Record<PublicImageCacheVerifyFallbackReason, number>>
  >;
}>;
export type PublicImageCacheVerifyOptions = Readonly<{
  receipt?: PublicImageCacheSeed | null;
  onFallback?(reason: PublicImageCacheVerifyFallbackReason): void;
}>;
export class PublicImageCacheBudgetExceeded extends Error {
  constructor(
    readonly capacity?: Readonly<{
      availableBytes: bigint;
      allocatedBytes: bigint;
    }>,
    options?: ErrorOptions,
  ) {
    super('PERSON_VM_PUBLIC_CACHE_BUDGET_EXCEEDED', options);
  }
}
export function isCapacityWriteError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}
type WriteBudget = Readonly<{
  bytes: bigint;
  blockBytes: bigint;
  checkpoint?(): Promise<void>;
  beforeWrite?(bytes: bigint): Promise<void>;
}>;
async function writeToCache<T>(write: () => Promise<T>) {
  try {
    return await write();
  } catch (error) {
    if (isCapacityWriteError(error))
      throw new PublicImageCacheBudgetExceeded(undefined, { cause: error });
    throw error;
  }
}

type CacheFile = { bytes: number; sha256: string };

const msbVersion = '0.7.16';
const flatAbi = 2;
const metadataLimit = 4 * 1024 * 1024;
/** Read buffer for read-only full SHA-256 verification (verifyFile without destination).
 * Basis: M1 Node v22.23.2 read-only benchmark on the sealed 2.620 GiB OCI cache
 * (4 interleaved rounds, 100% full SHA-256 match):
 *   gen-256KiB:    1489.6 ms median / 1499.3 ms mean (1.76 GiB/s)
 *   direct-2MiB:   1359.4 ms median / 1361.9 ms mean (1.93 GiB/s) <- fastest & tightest variance
 *   direct-4MiB:   1366.1 ms median / 1366.1 ms mean (1.92 GiB/s)
 * 2 MiB beats both 256 KiB (-8.7%, 8x fewer preads) and 4 MiB, halves memory
 * allocation, keeps 2x finer abort responsiveness, and aligns to the 1 MiB APFS
 * sparseimage band (Opus PR5 read-buffer experiment). */
const verifyReadChunkBytes = 2 * 1024 * 1024;
/** Copy buffer kept at 256 KiB for destination write paths (Opus P2-6: do not
 * switch unbenchmarked foreground writes to 4 MiB; preserves abort/yield cadence). */
const copyWriteChunkBytes = 256 * 1024;
/** Budget sampling and output.sync() batch stride for background disk-pool
 * seeding (Opus P2-3). Cuts ~18,800 per-256 KiB fsync pairs on a ~2.3-2.6 GiB
 * OCI cache down to ~320 while pre-authorizing each 16 MiB stride (and exact
 * partial tail) before write and flushing with output.sync() after each stride. */
const budgetSampleSyncStrideBytes = 16 * 1024 * 1024;
const sourceDirectories = [
  'manifests',
  'layers',
  'flat',
  'flat/refs',
  'flat/blobs',
];
const readOnly =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const readOnlyDirectory =
  constants.O_RDONLY |
  constants.O_DIRECTORY |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;
const cacheDirectories = ['.', ...sourceDirectories] as const;
const cacheDirectoriesBottomUp = [
  ...[...sourceDirectories].reverse(),
  '.',
] as const;

const processReceiptStats: {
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

export function recordPublicImageCacheReceiptHit() {
  processReceiptStats.hitCount += 1;
}
export function recordPublicImageCacheReceiptFallback(
  reason: PublicImageCacheVerifyFallbackReason,
) {
  processReceiptStats.fallbackCount += 1;
  processReceiptStats.fallbackByReason[reason] =
    (processReceiptStats.fallbackByReason[reason] ?? 0) + 1;
}
export function readPublicImageCacheReceiptStats(): PublicImageCacheReceiptStats {
  return Object.freeze({
    hitCount: processReceiptStats.hitCount,
    fallbackCount: processReceiptStats.fallbackCount,
    fallbackByReason: Object.freeze({
      ...processReceiptStats.fallbackByReason,
    }),
  });
}

function invalid(cause?: unknown): never {
  throw new PersonVmError('PROVIDER_FAILED', { cause });
}
function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function isDecimalBigInt(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value);
}
function isValidUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isValidMode(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0o7777
  );
}
function isSafeRelPath(value: unknown, allowDot: boolean): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (allowDot && value === '.') return true;
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\0') ||
    value.includes('\\')
  )
    return false;
  return value
    .split('/')
    .every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    );
}
function isValidSeedDirectory(
  value: unknown,
  allowDot: boolean,
): value is PublicImageCacheSeedDirectory {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const entry = value as Record<string, unknown>;
  return (
    isSafeRelPath(entry.relPath, allowDot) &&
    isDecimalBigInt(entry.dev) &&
    isDecimalBigInt(entry.ino) &&
    isDecimalBigInt(entry.ctimeNs) &&
    isValidUid(entry.uid) &&
    isValidMode(entry.mode)
  );
}
function isValidSeedFile(value: unknown): value is PublicImageCacheSeedFile {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const entry = value as Record<string, unknown>;
  return (
    isSafeRelPath(entry.relPath, false) &&
    isDecimalBigInt(entry.dev) &&
    isDecimalBigInt(entry.ino) &&
    isDecimalBigInt(entry.size) &&
    entry.size !== '0' &&
    isDecimalBigInt(entry.mtimeNs) &&
    isDecimalBigInt(entry.ctimeNs) &&
    isValidUid(entry.uid) &&
    isValidMode(entry.mode) &&
    isHash(entry.sha256)
  );
}
export function isValidPublicImageCacheSeed(
  value: unknown,
): value is PublicImageCacheSeed {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const seed = value as Record<string, unknown>;
  if (
    seed.version !== 1 ||
    typeof seed.image !== 'string' ||
    !/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/.test(seed.image) ||
    !isHash(seed.manifestSha256) ||
    !isValidSeedDirectory(seed.root, true) ||
    seed.root.relPath !== '.' ||
    !Array.isArray(seed.directories) ||
    seed.directories.length === 0 ||
    !Array.isArray(seed.files) ||
    seed.files.length === 0
  )
    return false;
  const root = seed.root;
  const seenDirs = new Set<string>();
  let matchedRoot = false;
  for (const dir of seed.directories) {
    if (
      !isValidSeedDirectory(dir, true) ||
      seenDirs.has(dir.relPath) ||
      dir.dev !== root.dev
    )
      return false;
    seenDirs.add(dir.relPath);
    if (dir.relPath === '.') {
      if (
        dir.ino !== root.ino ||
        dir.ctimeNs !== root.ctimeNs ||
        dir.uid !== root.uid ||
        dir.mode !== root.mode
      )
        return false;
      matchedRoot = true;
    }
  }
  if (!matchedRoot) return false;
  const seenFiles = new Set<string>();
  for (const file of seed.files) {
    if (
      !isValidSeedFile(file) ||
      seenFiles.has(file.relPath) ||
      file.dev !== root.dev
    )
      return false;
    seenFiles.add(file.relPath);
  }
  return true;
}
function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid();
  return value as Record<string, unknown>;
}
function parse(bytes: string | Buffer) {
  return object(JSON.parse(bytes.toString()));
}
function inside(path: string, root: string) {
  return path === root || path.startsWith(root + sep);
}

export function checkedPublicImageCache(
  input: PublicImageCache,
  image: string,
) {
  const { directory, manifestSha256 } = input;
  if (
    typeof directory !== 'string' ||
    !isAbsolute(directory) ||
    normalize(directory) !== directory ||
    directory.includes('\0') ||
    !isHash(manifestSha256) ||
    basename(directory) !== manifestSha256 ||
    !/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/.test(image)
  )
    invalid();
  return Object.freeze({
    directory,
    manifestSha256,
    ...(input.sourceOwner === 'root' && { sourceOwner: input.sourceOwner }),
  });
}

async function verifyDirectory(
  path: string,
  mode: number,
  uid = process.getuid?.(),
) {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o7777) !== mode ||
    stat.uid !== uid ||
    (await realpath(path)) !== path
  )
    invalid();
}

async function checkedFile(
  path: string,
  sealed: boolean,
  uid = process.getuid?.(),
) {
  const file = await open(path, readOnly);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (sealed ? (stat.mode & 0o7777) !== 0o444 : (stat.mode & 0o7022) !== 0) ||
      !Number.isSafeInteger(stat.size) ||
      stat.size <= 0
    )
      invalid();
    return { file, stat };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readMetadata(
  path: string,
  expected: { sha256: string; bytes?: number },
  signal: AbortSignal,
  uid?: number,
) {
  signal.throwIfAborted();
  const { file, stat } = await checkedFile(path, true, uid);
  try {
    if (
      stat.size > metadataLimit ||
      (expected.bytes !== undefined && stat.size !== expected.bytes)
    )
      invalid();
    const bytes = await file.readFile({ signal });
    if (bytes.length !== stat.size || sha256(bytes) !== expected.sha256)
      invalid();
    return parse(bytes);
  } finally {
    await file.close();
  }
}

// v0.7.16 saves a normalized image config along with the original config
// JSON. Bind both since the native cache hit consumes the normalized fields.
function validateNativeConfig(native: unknown, raw: Record<string, unknown>) {
  const config = object(raw.config);
  if (
    !isDeepStrictEqual(native, {
      env: config.Env ?? [],
      cmd: config.Cmd ?? null,
      entrypoint: config.Entrypoint ?? null,
      working_dir: config.WorkingDir ?? null,
      user: config.User ?? null,
      exposed_ports: Object.keys(config.ExposedPorts ?? {}).sort(),
      volumes: Object.keys(config.Volumes ?? {}).sort(),
      labels: config.Labels ?? {},
      stop_signal: config.StopSignal ?? null,
    })
  )
    invalid();
}

async function readSeed(
  input: PublicImageCache,
  image: string,
  signal: AbortSignal,
) {
  const { directory, manifestSha256, sourceOwner } = checkedPublicImageCache(
    input,
    image,
  );
  const uid = sourceOwner === 'root' ? 0 : undefined;
  await verifyDirectory(directory, 0o555, uid);
  const seal = await readMetadata(
    join(directory, 'manifest.json'),
    { sha256: manifestSha256 },
    signal,
    uid,
  );
  const digest = image.slice(image.indexOf('@') + 1);
  if (
    seal.version !== 1 ||
    seal.microsandbox !== msbVersion ||
    seal.image !== image ||
    seal.platform !== 'linux/arm64' ||
    seal.materialization !== 'flat' ||
    typeof seal.ociManifest !== 'string' ||
    'sha256:' + sha256(seal.ociManifest) !== digest ||
    !Array.isArray(seal.files)
  )
    invalid();
  const oci = parse(seal.ociManifest);
  const config = object(oci.config);
  if (
    oci.schemaVersion !== 2 ||
    oci.mediaType !== 'application/vnd.oci.image.manifest.v1+json' ||
    !isDigest(config.digest) ||
    !Array.isArray(oci.layers) ||
    oci.layers.length === 0 ||
    seal.files.length > oci.layers.length + 3
  )
    invalid();
  const files = new Map<string, CacheFile>();
  for (const row of seal.files) {
    const { path, bytes, sha256: hash } = object(row);
    if (
      typeof path !== 'string' ||
      files.has(path) ||
      typeof bytes !== 'number' ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      !isHash(hash)
    )
      invalid();
    files.set(path, { bytes, sha256: hash });
  }
  for (const subdirectory of sourceDirectories)
    await verifyDirectory(join(directory, subdirectory), 0o555, uid);

  const metadataPath = 'manifests/' + sha256(image) + '.json';
  const flatReferencePath = 'flat/refs/' + digest.replace(':', '_') + '.json';
  const metadataEntry = files.get(metadataPath);
  const flatEntry = files.get(flatReferencePath);
  if (!metadataEntry || !flatEntry) invalid();
  const metadata = await readMetadata(
    join(directory, metadataPath),
    metadataEntry,
    signal,
    uid,
  );
  const flat = await readMetadata(
    join(directory, flatReferencePath),
    flatEntry,
    signal,
    uid,
  );
  if (
    metadata.manifest_digest !== digest ||
    metadata.config_digest !== config.digest ||
    typeof metadata.raw_manifest_json !== 'string' ||
    !isDeepStrictEqual(parse(metadata.raw_manifest_json), oci) ||
    typeof metadata.raw_config_json !== 'string' ||
    'sha256:' + sha256(metadata.raw_config_json) !== config.digest ||
    !Array.isArray(metadata.layers) ||
    metadata.layers.length !== oci.layers.length ||
    flat.schema !== 1 ||
    flat.manifest_digest !== digest ||
    flat.materializer_abi !== flatAbi ||
    !isDigest(flat.artifact_digest)
  )
    invalid();

  const rawConfig = parse(metadata.raw_config_json);
  const rootfs = object(rawConfig.rootfs);
  const diffIds = rootfs.diff_ids;
  if (
    rawConfig.os !== 'linux' ||
    rawConfig.architecture !== 'arm64' ||
    rootfs.type !== 'layers' ||
    !Array.isArray(diffIds) ||
    diffIds.length !== oci.layers.length ||
    !diffIds.every(isDigest)
  )
    invalid();
  // Match the pinned MSB flat cache key, including ABI and ordered diff IDs.
  const abi = Buffer.alloc(4);
  abi.writeUInt32LE(flatAbi);
  const derivation = createHash('sha256')
    .update('microsandbox.flat-rootfs\0')
    .update(abi)
    .update(['', 'linux/arm64', digest, ...diffIds].join('\0'))
    .digest('hex');
  if (flat.derivation_digest !== 'sha256:' + derivation) invalid();
  validateNativeConfig(metadata.config, rawConfig);
  for (const [index, layer] of oci.layers.entries()) {
    const descriptor = object(layer);
    if (
      !isDigest(descriptor.digest) ||
      !isDeepStrictEqual(metadata.layers[index], {
        digest: descriptor.digest,
        media_type: descriptor.mediaType,
        size_bytes: descriptor.size,
        diff_id: diffIds[index],
      })
    )
      invalid();
  }
  const flatBlob =
    'flat/blobs/' + flat.artifact_digest.replace(':', '_') + '.raw';
  const blob = files.get(flatBlob);
  if (
    !blob ||
    blob.sha256 !== flat.artifact_digest.slice(7) ||
    blob.bytes !== flat.virtual_size_bytes
  )
    invalid();
  const expected = new Set([
    metadataPath,
    flatReferencePath,
    flatBlob,
    ...diffIds.map((id) => 'layers/' + id.replace(':', '_') + '.erofs'),
  ]);
  if (
    files.size !== expected.size ||
    [...expected].some((path) => !files.has(path))
  )
    invalid();

  const children = new Map<string, string[]>([['.', ['manifest.json']]]);
  for (const path of [...sourceDirectories, ...expected]) {
    const parent = dirname(path);
    const names = children.get(parent) ?? [];
    names.push(basename(path));
    children.set(parent, names);
  }
  for (const [parent, names] of children) {
    if (
      !isDeepStrictEqual(
        (await readdir(join(directory, parent))).sort(),
        names.sort(),
      )
    )
      invalid();
  }
  signal.throwIfAborted();
  return files;
}

export async function publicImageCacheBytes(
  input: PublicImageCache,
  image: string,
  signal: AbortSignal,
) {
  const entries = await readSeed(input, image, signal);
  return [...entries.values()].reduce(
    (sum, entry) => sum + BigInt(entry.bytes),
    0n,
  );
}

/** Read the exact flat root from a pinned public cache seal. Copy from the
 * descriptor whose immutable bytes were verified, never from a VM cache. */
export async function readPublicImageFlatRoot(
  input: PublicImageCache,
  image: string,
  signal: AbortSignal,
) {
  const entries = await readSeed(input, image, signal);
  const roots = [...entries].filter(([path]) => path.startsWith('flat/blobs/'));
  if (roots.length !== 1) invalid();
  const [path, proof] = roots[0]!;
  const source = join(input.directory, path);
  const uid = input.sourceOwner === 'root' ? 0 : undefined;
  await verifyFile(source, proof, signal, true, undefined, undefined, uid);
  return {
    ...proof,
    source,
    copyTo(destination: string, active: AbortSignal) {
      return verifyFile(
        source,
        proof,
        active,
        true,
        destination,
        undefined,
        uid,
      );
    },
  };
}

async function verifyFile(
  path: string,
  expected: CacheFile,
  signal: AbortSignal,
  sealed: boolean,
  destination?: string,
  budget?: WriteBudget,
  uid?: number,
) {
  signal.throwIfAborted();
  const { file, stat } = await checkedFile(path, sealed, uid);
  try {
    if (stat.size !== expected.bytes) invalid();
    const hash = createHash('sha256');
    let size = 0;
    if (!destination) {
      // Read directly from the checked descriptor without copying or generator
      // overhead, hashing every byte against the sealed SHA-256 digest.
      const buffer = Buffer.allocUnsafe(
        Math.max(1, Math.min(verifyReadChunkBytes, expected.bytes)),
      );
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > expected.bytes) invalid();
        hash.update(buffer.subarray(0, bytesRead));
      }
    } else {
      async function* chunks() {
        // Copy from the same descriptor whose ownership and mode were checked.
        const buffer = Buffer.allocUnsafe(
          Math.max(1, Math.min(copyWriteChunkBytes, expected.bytes)),
        );
        for (;;) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
          if (!bytesRead) break;
          size += bytesRead;
          if (size > expected.bytes) invalid();
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          yield chunk;
        }
      }
      const contents = chunks();
      if (budget) {
        await budget.beforeWrite?.(0n);
        const output = await writeToCache(() => open(destination, 'wx', 0o600));
        try {
          let written = 0;
          let strideRemaining = 0;
          for await (const chunk of contents) {
            let offset = 0;
            while (offset < chunk.length) {
              if (strideRemaining === 0) {
                strideRemaining = Math.min(
                  budgetSampleSyncStrideBytes,
                  expected.bytes - written,
                );
                await budget.beforeWrite?.(BigInt(strideRemaining));
              } else {
                await budget.checkpoint?.();
              }
              const sliceLength = Math.min(
                chunk.length - offset,
                strideRemaining,
              );
              const slice =
                offset === 0 && sliceLength === chunk.length
                  ? chunk
                  : chunk.subarray(offset, offset + sliceLength);
              await writeToCache(() => output.writeFile(slice));
              offset += sliceLength;
              written += sliceLength;
              strideRemaining -= sliceLength;
              if (strideRemaining === 0) {
                await writeToCache(() => output.sync());
              }
            }
          }
          if (strideRemaining > 0 && written > 0) {
            await writeToCache(() => output.sync());
          }
        } finally {
          await output.close();
        }
      } else {
        await writeFile(destination, contents, {
          flag: 'wx',
          mode: 0o600,
          signal,
        });
      }
    }
    if (size !== expected.bytes || hash.digest('hex') !== expected.sha256)
      invalid();
    signal.throwIfAborted();
  } finally {
    await file.close();
  }
}

async function privateCacheDirectory(path: string, create: boolean) {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (!create && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return false;
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7022) !== 0 ||
    (await realpath(path)) !== path
  )
    invalid();
  return true;
}

async function discardInterruptedStages(root: string, signal: AbortSignal) {
  // The caller holds the VM's physical owner until seeding has settled.
  // Another attempt cannot be writing within this VM's staging namespace.
  for (const name of await readdir(root)) {
    if (!/^\.public-oci-[A-Za-z0-9]{6}$/.test(name)) continue;
    signal.throwIfAborted();
    const stage = join(root, name);
    await verifyDirectory(stage, 0o700);
    const entries = await readdir(stage, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() || !/^\d+$/.test(entry.name)))
      invalid();
    for (const entry of entries) await unlink(join(stage, entry.name));
    await rmdir(stage);
  }
}

async function checkedNativeCacheRoot(
  input: PublicImageCache,
  nativeRoot: string,
) {
  const root = await realpath(nativeRoot);
  const mount = await realpath(dirname(nativeRoot));
  if (root !== join(mount, basename(nativeRoot))) invalid();
  await verifyDirectory(root, 0o700);
  if (inside(mount, input.directory) || inside(input.directory, mount))
    invalid();
  return root;
}

function expectedCacheChildren(files: ReadonlyMap<string, CacheFile>) {
  const children = new Map<string, string[]>([['.', []]]);
  for (const dir of sourceDirectories) children.set(dir, []);
  for (const path of [...sourceDirectories, ...files.keys()]) {
    const parent = dirname(path);
    const names = children.get(parent);
    if (!names) invalid();
    names.push(basename(path));
  }
  for (const names of children.values()) names.sort();
  return children;
}

async function openAndStatDirectory(path: string): Promise<BigIntStats> {
  const handle = await open(path, readOnlyDirectory);
  try {
    return await handle.stat({ bigint: true });
  } finally {
    await handle.close();
  }
}

async function capturePublicImageCacheSeed(
  root: string,
  input: PublicImageCache,
  image: string,
  files: ReadonlyMap<string, CacheFile>,
  signal: AbortSignal,
  budgeted: boolean,
): Promise<PublicImageCacheSeed> {
  const currentUid = process.getuid?.();
  if (currentUid === undefined) invalid();
  const uidBigInt = BigInt(currentUid);
  const cache = join(root, 'cache');
  const expectedChildren = expectedCacheChildren(files);
  const runSync = <T>(work: () => Promise<T>) =>
    budgeted ? writeToCache(work) : work();

  // Persist stage removal and verify mount, nativeRoot, and cache all reside on
  // the same volume. Capture runs post-link over only the 17 small fsyncs of an
  // already-completed seed, so budget.checkpoint is not re-entered here (still
  // honoring signal.throwIfAborted() on every entry).
  let mountDev: bigint;
  {
    const mountStat = await openAndStatDirectory(dirname(root));
    if (!mountStat.isDirectory()) invalid();
    mountDev = mountStat.dev;
  }

  let nativeDev: bigint;
  const nativeHandle = await open(root, readOnlyDirectory);
  try {
    await runSync(() => nativeHandle.sync());
    const nativeStat = await nativeHandle.stat({ bigint: true });
    if (
      !nativeStat.isDirectory() ||
      nativeStat.dev !== mountDev ||
      nativeStat.uid !== uidBigInt ||
      (nativeStat.mode & 0o7777n) !== 0o700n
    )
      invalid();
    nativeDev = nativeStat.dev;
  } finally {
    await nativeHandle.close();
  }

  let rootDev: bigint;
  {
    const cacheStat = await openAndStatDirectory(cache);
    if (
      !cacheStat.isDirectory() ||
      cacheStat.dev !== nativeDev ||
      cacheStat.uid !== uidBigInt ||
      (cacheStat.mode & 0o7022n) !== 0n ||
      (await realpath(cache)) !== cache
    )
      invalid();
    rootDev = cacheStat.dev;
  }

  // Sync and capture every file from the same O_RDONLY | O_NOFOLLOW | O_NONBLOCK
  // descriptor after full SHA-256 verification and staging link removal.
  const capturedFiles: PublicImageCacheSeedFile[] = [];
  const sortedEntries = [...files.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [relPath, entry] of sortedEntries) {
    signal.throwIfAborted();
    const filePath = join(cache, relPath);
    const file = await open(filePath, readOnly);
    try {
      await runSync(() => file.sync());
      const stat = await file.stat({ bigint: true });
      if (
        !stat.isFile() ||
        stat.dev !== rootDev ||
        stat.uid !== uidBigInt ||
        (stat.mode & 0o7022n) !== 0n ||
        stat.nlink !== 1n ||
        stat.size !== BigInt(entry.bytes)
      )
        invalid();
      capturedFiles.push(
        Object.freeze({
          relPath,
          dev: String(stat.dev),
          ino: String(stat.ino),
          size: String(stat.size),
          mtimeNs: String(stat.mtimeNs),
          ctimeNs: String(stat.ctimeNs),
          uid: Number(stat.uid),
          mode: Number(stat.mode & 0o7777n),
          sha256: entry.sha256,
        }),
      );
    } finally {
      await file.close();
    }
  }

  // Sync and capture every directory bottom-up via O_DIRECTORY | O_NOFOLLOW.
  const capturedDirs = new Map<string, PublicImageCacheSeedDirectory>();
  for (const relPath of cacheDirectoriesBottomUp) {
    signal.throwIfAborted();
    const dirPath = relPath === '.' ? cache : join(cache, relPath);
    const dir = await open(dirPath, readOnlyDirectory);
    try {
      await runSync(() => dir.sync());
      if ((await realpath(dirPath)) !== dirPath) invalid();
      const expectedNames = expectedChildren.get(relPath);
      if (
        !expectedNames ||
        !isDeepStrictEqual((await readdir(dirPath)).sort(), expectedNames)
      )
        invalid();
      const stat = await dir.stat({ bigint: true });
      const pathStat = await lstat(dirPath, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.dev !== rootDev ||
        stat.uid !== uidBigInt ||
        (stat.mode & 0o7022n) !== 0n ||
        !pathStat.isDirectory() ||
        pathStat.dev !== stat.dev ||
        pathStat.ino !== stat.ino ||
        pathStat.ctimeNs !== stat.ctimeNs
      )
        invalid();
      capturedDirs.set(
        relPath,
        Object.freeze({
          relPath,
          dev: String(stat.dev),
          ino: String(stat.ino),
          ctimeNs: String(stat.ctimeNs),
          uid: Number(stat.uid),
          mode: Number(stat.mode & 0o7777n),
        }),
      );
    } finally {
      await dir.close();
    }
  }

  const rootDir = capturedDirs.get('.');
  if (!rootDir) invalid();
  const sortedDirectories = [...cacheDirectories]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((relPath) => capturedDirs.get(relPath)!);

  signal.throwIfAborted();
  return Object.freeze({
    version: 1 as const,
    image,
    manifestSha256: input.manifestSha256,
    root: rootDir,
    directories: Object.freeze(sortedDirectories),
    files: Object.freeze(capturedFiles),
  });
}

async function verifyMountedCacheFull(
  root: string,
  files: ReadonlyMap<string, CacheFile>,
  signal: AbortSignal,
) {
  const cache = join(root, 'cache');
  for (const path of [
    cache,
    ...sourceDirectories.map((name) => join(cache, name)),
  ]) {
    if (!(await privateCacheDirectory(path, false))) invalid();
  }
  for (const [name, entry] of files)
    await verifyFile(join(cache, name), entry, signal, false);
  signal.throwIfAborted();
}

async function checkReceiptWithLoadedSeal(
  root: string,
  input: PublicImageCache,
  image: string,
  files: ReadonlyMap<string, CacheFile>,
  receipt: PublicImageCacheSeed | null | undefined,
  signal: AbortSignal,
): Promise<PublicImageCacheReceiptAttempt> {
  signal.throwIfAborted();
  if (receipt === undefined) return { ok: false, reason: 'missing-receipt' };
  if (!isValidPublicImageCacheSeed(receipt))
    return { ok: false, reason: 'invalid-receipt' };
  if (
    receipt.image !== image ||
    receipt.manifestSha256 !== input.manifestSha256
  )
    return { ok: false, reason: 'seal-mismatch' };

  const receiptDirMap = new Map(
    receipt.directories.map((dir) => [dir.relPath, dir]),
  );
  if (
    receiptDirMap.size !== cacheDirectories.length ||
    cacheDirectories.some((relPath) => !receiptDirMap.has(relPath))
  )
    return { ok: false, reason: 'entry-set-mismatch' };

  const receiptFileMap = new Map(
    receipt.files.map((file) => [file.relPath, file]),
  );
  if (
    receiptFileMap.size !== files.size ||
    [...files.keys()].some((relPath) => !receiptFileMap.has(relPath))
  )
    return { ok: false, reason: 'entry-set-mismatch' };

  for (const [relPath, sealEntry] of files) {
    const expected = receiptFileMap.get(relPath)!;
    if (expected.sha256 !== sealEntry.sha256)
      return { ok: false, reason: 'file-sha256-mismatch' };
    if (expected.size !== String(sealEntry.bytes))
      return { ok: false, reason: 'seal-mismatch' };
  }

  const currentUid = process.getuid?.();
  if (currentUid === undefined) return { ok: false, reason: 'root-mismatch' };
  const uidBigInt = BigInt(currentUid);

  // Verify live mount (dirname(root)), nativeRoot, and cache root all reside on
  // the same mounted volume so an overmount on mount/microsandbox cannot spoof
  // the verified APFS mount. Note: macOS APFS sparseimage st_dev changes across
  // detach/attach; therefore all directory and file checks compare
  // stat.dev === liveRootDev (while internal receipt consistency already
  // verified every receipt entry's dev matched receipt.root.dev at capture time).
  let mountDev: bigint;
  try {
    const mountStat = await openAndStatDirectory(dirname(root));
    if (!mountStat.isDirectory()) return { ok: false, reason: 'root-mismatch' };
    mountDev = mountStat.dev;
  } catch {
    signal.throwIfAborted();
    return { ok: false, reason: 'root-mismatch' };
  }

  let nativeDev: bigint;
  try {
    const nativeStat = await openAndStatDirectory(root);
    if (
      !nativeStat.isDirectory() ||
      nativeStat.dev !== mountDev ||
      nativeStat.uid !== uidBigInt ||
      (nativeStat.mode & 0o7777n) !== 0o700n
    )
      return { ok: false, reason: 'root-mismatch' };
    nativeDev = nativeStat.dev;
  } catch {
    signal.throwIfAborted();
    return { ok: false, reason: 'root-mismatch' };
  }

  const cache = join(root, 'cache');
  let liveRootDev: bigint;
  try {
    const cacheStat = await openAndStatDirectory(cache);
    if (
      !cacheStat.isDirectory() ||
      cacheStat.dev !== nativeDev ||
      cacheStat.uid !== uidBigInt ||
      (cacheStat.mode & 0o7022n) !== 0n ||
      (await realpath(cache)) !== cache
    )
      return { ok: false, reason: 'root-mismatch' };
    liveRootDev = cacheStat.dev;
  } catch {
    signal.throwIfAborted();
    return { ok: false, reason: 'root-mismatch' };
  }

  // Verify every directory in parent-before-child order via O_DIRECTORY | O_NOFOLLOW:
  // 1) exact directory tree children set (no extra or missing files/directories);
  // 2) dev === liveRootDev, ino, ctimeNs, uid, mode (prevents whole-dir rename swap).
  const expectedChildren = expectedCacheChildren(files);
  for (const relPath of cacheDirectories) {
    signal.throwIfAborted();
    const dirPath = relPath === '.' ? cache : join(cache, relPath);
    const expectedDir = receiptDirMap.get(relPath)!;
    let dirHandle: Awaited<ReturnType<typeof open>>;
    try {
      dirHandle = await open(dirPath, readOnlyDirectory);
    } catch (error) {
      signal.throwIfAborted();
      return {
        ok: false,
        reason:
          (error as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? 'entry-set-mismatch'
            : 'directory-mismatch',
      };
    }
    try {
      const dirStat = await dirHandle.stat({ bigint: true });
      if (
        !dirStat.isDirectory() ||
        dirStat.dev !== liveRootDev ||
        dirStat.uid !== uidBigInt ||
        (dirStat.mode & 0o7022n) !== 0n ||
        (await realpath(dirPath)) !== dirPath
      )
        return { ok: false, reason: 'directory-mismatch' };
      const actualNames = (await readdir(dirPath)).sort();
      const expectedNames = expectedChildren.get(relPath)!;
      if (!isDeepStrictEqual(actualNames, expectedNames))
        return { ok: false, reason: 'entry-set-mismatch' };
      const pathStat = await lstat(dirPath, { bigint: true });
      const afterDirStat = await dirHandle.stat({ bigint: true });
      if (
        !pathStat.isDirectory() ||
        pathStat.dev !== dirStat.dev ||
        pathStat.ino !== dirStat.ino ||
        pathStat.ctimeNs !== dirStat.ctimeNs ||
        afterDirStat.ctimeNs !== dirStat.ctimeNs ||
        String(dirStat.ino) !== expectedDir.ino ||
        String(dirStat.ctimeNs) !== expectedDir.ctimeNs ||
        dirStat.uid !== BigInt(expectedDir.uid) ||
        (dirStat.mode & 0o7777n) !== BigInt(expectedDir.mode)
      )
        return { ok: false, reason: 'directory-mismatch' };
    } catch {
      signal.throwIfAborted();
      return { ok: false, reason: 'directory-mismatch' };
    } finally {
      await dirHandle.close();
    }
  }

  // Verify every file by opening with O_RDONLY | O_NOFOLLOW | O_NONBLOCK and
  // calling fstat({ bigint: true }) on the exact same descriptor.
  for (const [relPath, sealEntry] of files) {
    signal.throwIfAborted();
    const expectedFile = receiptFileMap.get(relPath)!;
    const filePath = join(cache, relPath);
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(filePath, readOnly);
    } catch {
      signal.throwIfAborted();
      return { ok: false, reason: 'file-open-failed' };
    }
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile()) return { ok: false, reason: 'file-stat-mismatch' };
      if (stat.nlink !== 1n) return { ok: false, reason: 'file-nlink-invalid' };
      if (
        stat.dev !== liveRootDev ||
        String(stat.ino) !== expectedFile.ino ||
        String(stat.size) !== expectedFile.size ||
        stat.size !== BigInt(sealEntry.bytes) ||
        String(stat.mtimeNs) !== expectedFile.mtimeNs ||
        String(stat.ctimeNs) !== expectedFile.ctimeNs ||
        stat.uid !== BigInt(expectedFile.uid) ||
        stat.uid !== uidBigInt ||
        (stat.mode & 0o7777n) !== BigInt(expectedFile.mode) ||
        (stat.mode & 0o7022n) !== 0n
      )
        return { ok: false, reason: 'file-stat-mismatch' };
      if (expectedFile.sha256 !== sealEntry.sha256)
        return { ok: false, reason: 'file-sha256-mismatch' };
    } catch {
      signal.throwIfAborted();
      return { ok: false, reason: 'file-stat-mismatch' };
    } finally {
      await file.close();
    }
  }

  // Post-file-loop directory re-check closes any path-vs-fd race where an
  // intermediate directory was replaced while individual files were opened.
  for (const relPath of cacheDirectories) {
    signal.throwIfAborted();
    const dirPath = relPath === '.' ? cache : join(cache, relPath);
    const expectedDir = receiptDirMap.get(relPath)!;
    try {
      const stat = await lstat(dirPath, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.dev !== liveRootDev ||
        String(stat.ino) !== expectedDir.ino ||
        String(stat.ctimeNs) !== expectedDir.ctimeNs ||
        stat.uid !== BigInt(expectedDir.uid) ||
        stat.uid !== uidBigInt ||
        (stat.mode & 0o7777n) !== BigInt(expectedDir.mode) ||
        (stat.mode & 0o7022n) !== 0n
      )
        return { ok: false, reason: 'directory-mismatch' };
    } catch {
      signal.throwIfAborted();
      return { ok: false, reason: 'directory-mismatch' };
    }
  }

  signal.throwIfAborted();
  return {
    ok: true,
    verifiedDirectories: cacheDirectories.length,
    verifiedFiles: files.size,
  };
}

/** Fast-path receipt check only (without running full SHA-256 fallback). Used
 * so lease holders can execute fstat receipt verification inside a short-lived
 * lease transaction and exit the transaction before any slow full-hash fallback. */
export async function tryVerifyPublicImageCacheReceipt(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  signal: AbortSignal,
  receipt: PublicImageCacheSeed | null | undefined,
): Promise<PublicImageCacheReceiptAttempt> {
  try {
    const root = await checkedNativeCacheRoot(input, nativeRoot);
    const files = await readSeed(input, image, signal);
    return await checkReceiptWithLoadedSeal(
      root,
      input,
      image,
      files,
      receipt,
      signal,
    );
  } catch {
    signal.throwIfAborted();
    invalid();
  }
}

/** Verify a seeded private OCI cache using a bound fstat receipt when valid,
 * automatically falling back (fail-closed) to full SHA-256 verification on any
 * missing/invalid receipt, seal mismatch, tree entry difference, metadata
 * deviation, hard link, symlink, or open error. */
export async function verifySeededPublicImageCacheWithReceipt(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  signal: AbortSignal,
  options?: PublicImageCacheVerifyOptions,
): Promise<PublicImageCacheVerifyResult> {
  try {
    const root = await checkedNativeCacheRoot(input, nativeRoot);
    const files = await readSeed(input, image, signal);
    const attempt = await checkReceiptWithLoadedSeal(
      root,
      input,
      image,
      files,
      options?.receipt,
      signal,
    );
    if (attempt.ok) {
      recordPublicImageCacheReceiptHit();
      return Object.freeze({
        cacheReceipt: 'hit' as const,
        verifiedFiles: attempt.verifiedFiles,
        verifiedDirectories: attempt.verifiedDirectories,
      });
    }
    recordPublicImageCacheReceiptFallback(attempt.reason);
    try {
      options?.onFallback?.(attempt.reason);
    } catch {
      // Telemetry callbacks must never abort fail-closed full verification.
    }
    await verifyMountedCacheFull(root, files, signal);
    return Object.freeze({
      cacheReceipt: 'fallback-full' as const,
      reason: attempt.reason,
      verifiedFiles: files.size,
    });
  } catch {
    signal.throwIfAborted();
    invalid();
  }
}

/** Full SHA-256 verification returning the verified file count. */
export async function verifySeededPublicImageCacheFull(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  signal: AbortSignal,
): Promise<number> {
  try {
    const root = await checkedNativeCacheRoot(input, nativeRoot);
    const files = await readSeed(input, image, signal);
    await verifyMountedCacheFull(root, files, signal);
    return files.size;
  } catch {
    signal.throwIfAborted();
    invalid();
  }
}

/** A Host-verified pool binding already seeded these bytes. Rehash the exact
 * mounted files against the current seal without reopening public blobs. */
export async function verifySeededPublicImageCache(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  signal: AbortSignal,
) {
  await verifySeededPublicImageCacheFull(input, image, nativeRoot, signal);
}

type CacheRefreshIntent = Readonly<{
  version: 1;
  previous: string | null;
  installed: string;
}>;

async function cacheDirectoryInode(path: string, device: bigint) {
  if (!(await privateCacheDirectory(path, false))) return null;
  const stat = await lstat(path, { bigint: true });
  if (stat.dev !== device) invalid();
  return String(stat.ino);
}
const validInode = (value: unknown) =>
  typeof value === 'string' && /^\d+$/.test(value);
const cacheRefreshDirectory = (
  root: string,
  claimId: string,
  image: string,
  seal: string,
) =>
  join(root, '.public-oci-refresh-' + sha256(`${claimId}\0${image}\0${seal}`));

export async function hasPendingPublicCacheRefresh(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  claimId: string,
) {
  const root = await checkedNativeCacheRoot(input, nativeRoot);
  const transaction = cacheRefreshDirectory(
    root,
    claimId,
    image,
    input.manifestSha256,
  );
  return (
    (await privateCacheDirectory(transaction, false)) &&
    Boolean(await readCacheRefreshIntent(join(transaction, 'intent.json'))) &&
    (await privateCacheDirectory(join(transaction, 'cache'), false))
  );
}

async function readCacheRefreshRecord(path: string): Promise<unknown> {
  const file = await open(path, readOnly).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    // A process may exit after linking the final name, before unlinking
    // its staging alias. Both names then refer to the same synced file.
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size > 4096 ||
      stat.nlink > 2
    )
      invalid();
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

async function readCacheRefreshIntent(path: string) {
  const intent = (await readCacheRefreshRecord(path)) as
    CacheRefreshIntent | undefined;
  if (intent === undefined) return null;
  if (
    !intent ||
    intent.version !== 1 ||
    !validInode(intent.installed) ||
    (intent.previous !== null && !validInode(intent.previous))
  )
    invalid();
  return intent;
}

/** Same-owner first native create. The caller has proved the original pooled
 * claim and mounted image. Stage and flush the full current seal before moving
 * any existing cache, and retain the entire previous directory on that disk. */
export async function refreshSeededPublicImageCache(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  claimId: string,
  signal: AbortSignal,
) {
  const root = await checkedNativeCacheRoot(input, nativeRoot);
  // The verified image is stable across mounts, but its guest device number
  // can change. Check the live mount device and persist only in-volume inodes.
  const { dev } = await lstat(root, { bigint: true });
  const transaction = cacheRefreshDirectory(
    root,
    claimId,
    image,
    input.manifestSha256,
  );
  const cache = join(root, 'cache');
  const previous = join(transaction, 'previous');
  const staged = join(transaction, 'cache');
  const intentPath = join(transaction, 'intent.json');
  const originPath = 'owner.json';
  const owner = { version: 1, claimId, image, seal: input.manifestSha256 };
  signal.throwIfAborted();
  if (!(await privateCacheDirectory(transaction, false))) {
    const original = await cacheDirectoryInode(cache, dev);
    if (!original) invalid();
    // Publish the same-owner staging directory before copying any payload.
    // Only this small metadata directory has a random initialization name.
    const scratch = await mkdtemp(join(root, '.public-oci-refresh-owner-'));
    let published = false;
    try {
      await publishDiskPoolRecord(
        join(scratch, originPath),
        { ...owner, original },
        { signal },
      );
      signal.throwIfAborted();
      await rename(scratch, transaction);
      published = true;
      await syncDiskPoolDirectory(root);
    } finally {
      if (!published) await rm(scratch, { force: true, recursive: true });
    }
  }

  let intent = await readCacheRefreshIntent(intentPath);
  if (!intent) {
    const origin = (await readCacheRefreshRecord(
      join(transaction, originPath),
    )) as (typeof owner & { original: string }) | undefined;
    if (
      !origin ||
      !validInode(origin.original) ||
      !isDeepStrictEqual(origin, { ...owner, original: origin.original }) ||
      (await cacheDirectoryInode(cache, dev)) !== origin.original ||
      (await cacheDirectoryInode(previous, dev))
    )
      invalid();
    await syncDiskPoolDirectory(root);
    const hasStage = await privateCacheDirectory(staged, false);
    const alreadyCurrent =
      !hasStage &&
      (await verifySeededPublicImageCache(input, image, root, signal).then(
        () => true,
        () => false,
      ));
    signal.throwIfAborted();
    if (alreadyCurrent) {
      intent = { version: 1, previous: null, installed: origin.original };
    } else {
      // Resume the exact stage. The seeder checks existing public bytes and
      // only writes missing files after clearing its own interrupted scratch.
      await seedPublicImageCache(input, image, transaction, signal);
      const installed = await cacheDirectoryInode(staged, dev);
      if (!installed) invalid();
      const files = await readSeed(input, image, signal);
      for (const name of files.keys()) {
        signal.throwIfAborted();
        const { file } = await checkedFile(join(staged, name), false);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      }
      for (const directory of [...sourceDirectories].reverse())
        await syncDiskPoolDirectory(join(staged, directory));
      await syncDiskPoolDirectory(staged);
      intent = { version: 1, previous: origin.original, installed };
    }
    await publishDiskPoolRecord(intentPath, intent, { signal });
  }
  await syncDiskPoolDirectory(transaction);
  const active = await cacheDirectoryInode(cache, dev);
  const old = await cacheDirectoryInode(previous, dev);
  const next = await cacheDirectoryInode(staged, dev);
  if (active !== intent.installed) {
    if (!intent.previous || next !== intent.installed) invalid();
    await verifySeededPublicImageCache(input, image, transaction, signal);
    // The lease serializes this pair of moves. Every already present
    // destination must be exactly the one captured by the durable intent.
    if (old) {
      if (old !== intent.previous || active) invalid();
    } else {
      if (active !== intent.previous) invalid();
      signal.throwIfAborted();
      await rename(cache, previous);
    }
    await syncDiskPoolDirectory(transaction);
    await syncDiskPoolDirectory(root);
    signal.throwIfAborted();
    await rename(staged, cache);
  } else if (next || old !== intent.previous) invalid();
  await syncDiskPoolDirectory(transaction);
  await syncDiskPoolDirectory(root);
  await verifySeededPublicImageCache(input, image, root, signal);
}

/** Under the VM owner, seed only public bytes into the existing encrypted
 * per-VM cache. MSB can create locks and staging files only in that private
 * cache. Host publication must stage these exact entries from a fresh,
 * digest-pinned native pull, then seal and retain the immutable generation. */
export async function seedPublicImageCache(
  input: PublicImageCache,
  image: string,
  nativeRoot: string,
  signal: AbortSignal,
  budget?: WriteBudget,
) {
  try {
    const root = await checkedNativeCacheRoot(input, nativeRoot);
    const files = await readSeed(input, image, signal);
    if (budget) {
      const needed = [...files.values()].reduce((total, file) => {
        const size = BigInt(file.bytes);
        return (
          total +
          ((size + budget.blockBytes - 1n) / budget.blockBytes) *
            budget.blockBytes
        );
      }, 0n);
      if (needed > budget.bytes) throw new PublicImageCacheBudgetExceeded();
      await budget.beforeWrite?.(0n);
    }
    await discardInterruptedStages(root, signal);
    const cache = join(root, 'cache');
    const directories = [
      cache,
      ...sourceDirectories.map((name) => join(cache, name)),
    ];
    const existingDirectories = new Set<string>();
    for (const path of directories) {
      if (await privateCacheDirectory(path, false))
        existingDirectories.add(path);
    }
    const stagePrefix = join(root, '.public-oci-');
    const stage = budget
      ? await writeToCache(() => mkdtemp(stagePrefix))
      : await mkdtemp(stagePrefix);
    let failure: { error: unknown } | undefined;
    try {
      if (budget) await writeToCache(() => syncDiskPoolDirectory(root));
      const staged = new Map<string, { path: string; entry: CacheFile }>();
      for (const [name, entry] of files) {
        const destination = join(cache, name);
        let exists = false;
        if (existingDirectories.has(dirname(destination))) {
          try {
            await verifyFile(destination, entry, signal, false);
            exists = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        const path = exists ? undefined : join(stage, String(staged.size));
        await verifyFile(
          join(input.directory, name),
          entry,
          signal,
          true,
          path,
          path ? budget : undefined,
          input.sourceOwner === 'root' ? 0 : undefined,
        );
        if (path !== undefined) staged.set(destination, { path, entry });
      }
      for (const path of directories) {
        if (budget) {
          await budget.beforeWrite?.(0n);
          await writeToCache(async () => {
            await privateCacheDirectory(path, true);
            await syncDiskPoolDirectory(dirname(path));
          });
        } else await privateCacheDirectory(path, true);
      }
      // Link only from private staging. An already verified private entry
      // needs no second copy, including after an interrupted partial install.
      for (const [destination, { path, entry }] of staged) {
        signal.throwIfAborted();
        try {
          if (budget) {
            await budget.beforeWrite?.(0n);
            await writeToCache(async () => {
              await link(path, destination);
              await syncDiskPoolDirectory(dirname(destination));
            });
          } else await link(path, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          await verifyFile(destination, entry, signal, false);
        }
      }
    } catch (error) {
      failure = { error };
    }
    try {
      await rm(stage, { recursive: true, force: true });
    } catch (cleanup) {
      const cause = new AggregateError(
        failure ? [failure.error, cleanup] : [cleanup],
      );
      if (failure?.error instanceof PublicImageCacheBudgetExceeded)
        throw new PublicImageCacheBudgetExceeded(failure.error.capacity, {
          cause,
        });
      if (failure?.error instanceof DiskPoolBudgetExceeded)
        throw new DiskPoolBudgetExceeded(failure.error.capacity, {
          cause,
          fixed: failure.error.fixed,
        });
      if (failure?.error instanceof DiskPoolForegroundDeferred)
        throw new DiskPoolForegroundDeferred({ cause });
      throw cause;
    }
    if (failure) throw failure.error;
    signal.throwIfAborted();
    return await capturePublicImageCacheSeed(
      root,
      input,
      image,
      files,
      signal,
      Boolean(budget),
    );
  } catch (error) {
    if (!budget) signal.throwIfAborted();
    if (
      error instanceof PublicImageCacheBudgetExceeded ||
      error instanceof DiskPoolBudgetExceeded ||
      error instanceof DiskPoolForegroundDeferred
    )
      throw error;
    // Joined cleanup failures retain the original operation and cleanup
    // errors even when the caller concurrently cancels.
    if (!(error instanceof AggregateError)) signal.throwIfAborted();
    invalid(error);
  }
}
