import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PersonVmError } from './contract.ts';
import { missing, privatePersonVmDirectory } from './disk-pool-ledger.ts';
import type { PersonVmDiskIdentity } from './encrypted-disk.ts';
import { hostEnvironment, runCommand, type CommandRunner } from './process.ts';

type LegacyFileReceipt = PersonVmDiskIdentity & { volumeUuid?: never };
type VolumeFileReceipt = Readonly<{
  volumeUuid: string;
  inode: string;
  device?: never;
}>;
export type DiskFileReceipt = LegacyFileReceipt | VolumeFileReceipt;
export type DiskManifest = Readonly<{
  vmId: string;
  poolClaimId?: string;
  poolSource?: string;
}> &
  (
    | (LegacyFileReceipt & { version: 1; legacyDevice?: never })
    | (VolumeFileReceipt & { version: 2; legacyDevice?: string })
  );
export type StorageVolume = Readonly<{ device: string; volumeUuid: string }>;

const decimal = (value: unknown): value is string =>
  typeof value === 'string' && /^\d+$/.test(value);
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) &&
  value !== '00000000-0000-0000-0000-000000000000';

function invalid(): never {
  throw new PersonVmError('CLEANUP_INCOMPLETE');
}

export function isDiskFileReceipt(value: unknown): value is DiskFileReceipt {
  if (!value || typeof value !== 'object') return false;
  const { inode, volumeUuid, device } = value as Record<string, unknown>;
  return (
    decimal(inode) &&
    (volumeUuid === undefined
      ? decimal(device)
      : uuid(volumeUuid) && device === undefined)
  );
}

/** A legacy match still needs the caller's key, link and offline checks. */
export function matchesDiskFile(
  file: PersonVmDiskIdentity,
  receipt: DiskFileReceipt,
  volume: StorageVolume,
) {
  return (
    file.device === volume.device &&
    file.inode === receipt.inode &&
    (receipt.volumeUuid === undefined ||
      receipt.volumeUuid === volume.volumeUuid)
  );
}

export async function readDiskManifest(
  path: string,
  device: string,
  { singleLink = false }: { singleLink?: boolean } = {},
): Promise<DiskManifest | null> {
  const directory = await privatePersonVmDirectory(dirname(path));
  if (!directory) return null;
  if (String((await lstat(directory, { bigint: true })).dev) !== device)
    invalid();
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!file) return null;
  try {
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      String(stat.dev) !== device ||
      stat.uid !== BigInt(process.getuid!()) ||
      (stat.mode & 0o7777n) !== 0o600n ||
      (singleLink && stat.nlink !== 1n) ||
      stat.size > 1024n
    )
      invalid();
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== stat.size) invalid();
    const value: unknown = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    if (!isDiskFileReceipt(value)) invalid();
    const receipt = value as DiskManifest;
    if (
      typeof receipt.vmId !== 'string' ||
      (receipt.poolClaimId !== undefined &&
        typeof receipt.poolClaimId !== 'string') ||
      (receipt.poolSource !== undefined &&
        typeof receipt.poolSource !== 'string') ||
      (receipt.volumeUuid === undefined
        ? receipt.version !== 1 || receipt.legacyDevice !== undefined
        : receipt.version !== 2 ||
          (receipt.legacyDevice !== undefined &&
            !decimal(receipt.legacyDevice)))
    )
      invalid();
    return receipt;
  } finally {
    await file.close();
  }
}

const sameDirectory = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;

/** Cache by the live directory identity. A remount with a new st_dev must
 * resolve the UUID again, and files always compare against the current st_dev. */
export class DiskStorageVolume {
  private cached?: { root: BigIntStats; volume: StorageVolume };

  constructor(
    private readonly path: string,
    private readonly run: CommandRunner = runCommand,
  ) {}

  async read(signal: AbortSignal): Promise<StorageVolume> {
    signal.throwIfAborted();
    const path = await privatePersonVmDirectory(this.path);
    if (!path) invalid();
    const root = await lstat(path, { bigint: true });
    if (!root.isDirectory()) invalid();
    if (
      process.platform === 'darwin' &&
      this.cached &&
      sameDirectory(root, this.cached.root)
    )
      return this.cached.volume;

    const env = hostEnvironment(path);
    let volumeUuid: unknown;
    if (process.platform === 'darwin') {
      // diskutil accepts mountpoints and device nodes, not arbitrary paths.
      const device = (
        await this.run({
          executable: '/usr/bin/stat',
          args: ['-f', '%d %Sd', path],
          env,
          signal,
        })
      ).trim();
      const [number, name] = device.split(' ');
      if (
        number !== String(root.dev) ||
        !name ||
        !/^disk\d+(?:s\d+)*$/.test(name)
      )
        invalid();
      const plist = await this.run({
        executable: '/usr/sbin/diskutil',
        args: ['info', '-plist', `/dev/${name}`],
        env,
        signal,
      });
      volumeUuid = (
        await this.run({
          executable: '/usr/bin/plutil',
          args: ['-extract', 'VolumeUUID', 'raw', '-o', '-', '-'],
          env,
          signal,
          input: Buffer.from(plist),
        })
      )
        .trim()
        .toLowerCase();
    } else if (process.platform === 'linux') {
      const result = await this.run({
        executable: '/usr/bin/findmnt',
        args: [
          '--json',
          '--first-only',
          '--output',
          'UUID,MAJ:MIN',
          '--target',
          path,
        ],
        env,
        signal,
      });
      const { filesystems } = JSON.parse(result) as {
        filesystems?: { uuid?: unknown; 'maj:min': string }[];
      };
      // Linux dev_t stores the high bits of major and minor out of order.
      const major = ((root.dev >> 8n) & 0xfffn) | ((root.dev >> 32n) & ~0xfffn);
      const minor = (root.dev & 0xffn) | ((root.dev >> 12n) & ~0xffn);
      if (
        filesystems?.length !== 1 ||
        filesystems[0]?.['maj:min'] !== `${major}:${minor}`
      )
        invalid();
      const id = filesystems[0].uuid;
      volumeUuid = typeof id === 'string' ? id.toLowerCase() : id;
    }
    signal.throwIfAborted();
    if (
      !uuid(volumeUuid) ||
      !sameDirectory(root, await lstat(path, { bigint: true }))
    )
      invalid();
    const volume = Object.freeze({ device: String(root.dev), volumeUuid });
    this.cached = { root, volume };
    return volume;
  }
}
