import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { syncDiskPoolDirectory } from './disk-pool-ledger.ts';

export const resignSystemDiskPending = '.allrice-dsh-system-disk-pending';

export type SystemDiskProof = Readonly<{ bytes: number; sha256: string }>;
export type ResignSystemDisk = SystemDiskProof & {
  copyTo(destination: string, signal: AbortSignal): Promise<void>;
};

async function measure(
  path: string,
  device: bigint,
  signal: AbortSignal,
  bytes?: number,
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.dev !== device ||
      stat.nlink !== 1n ||
      stat.uid !== BigInt(process.getuid?.() ?? -1) ||
      (stat.mode & 0o022n) !== 0n ||
      stat.size <= 0n ||
      stat.size > BigInt(Number.MAX_SAFE_INTEGER) ||
      (await realpath(path)) !== path
    )
      throw Error('vm_resign_system_disk_identity');
    const size = Number(stat.size);
    if (bytes !== undefined && size < bytes)
      throw Error('vm_resign_system_disk_size');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const padding =
      bytes === undefined ? undefined : Buffer.alloc(buffer.length);
    const hash = createHash('sha256');
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const measured = offset < (bytes ?? size);
      const end = measured ? (bytes ?? size) : size;
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, end - offset),
        offset,
      );
      if (!bytesRead) throw Error('vm_resign_system_disk_read');
      const chunk = buffer.subarray(0, bytesRead);
      if (measured) hash.update(chunk);
      else if (!chunk.equals(padding!.subarray(0, bytesRead)))
        throw Error('vm_resign_system_disk_padding');
      offset += bytesRead;
    }
    signal.throwIfAborted();
    return { bytes: bytes ?? size, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

export function personVmResignSystemDisk(
  disk: string,
  operation: string,
  device: bigint,
  signal: AbortSignal,
) {
  const backup = join(
    dirname(disk),
    '.allrice-system-disk-' + operation + '.raw',
  );
  const staging = backup + '.tmp';
  const exists = (path: string) =>
    lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );

  async function verify(
    path: string,
    expected: SystemDiskProof,
    capacity = expected.bytes,
  ) {
    const stat = await lstat(path);
    if (
      stat.size !== capacity ||
      !isDeepStrictEqual(
        await measure(path, device, signal, expected.bytes),
        expected,
      )
    )
      throw Error('vm_resign_system_disk_digest');
  }

  async function syncFile(path: string) {
    const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }

  return {
    stagePending: () => exists(staging),
    hasBackup: () => exists(backup),
    observeOriginal: () => measure(disk, device, signal),
    verifyBackup: (expected: SystemDiskProof) => verify(backup, expected),
    verifyReplacement: (expected: SystemDiskProof, capacity: number) =>
      verify(disk, expected, capacity),
    async backUp(expected: SystemDiskProof, guard: () => Promise<void>) {
      if (!(await exists(backup))) {
        await rm(staging, { force: true });
        await copyFile(
          disk,
          staging,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        await verify(staging, expected);
        await syncFile(staging);
        await guard();
        await rename(staging, backup);
        await syncDiskPoolDirectory(dirname(backup));
      }
      await verify(backup, expected);
    },
    async replace(
      original: SystemDiskProof,
      source: ResignSystemDisk | undefined,
      guard: () => Promise<void>,
    ) {
      await rm(staging, { force: true });
      if (!source) {
        // Restore the verified snapshot atomically without allocating space
        // for another copy. A retry after the rename revalidates the root.
        if (await exists(backup)) {
          await verify(backup, original);
          await guard();
          await rename(backup, disk);
          await syncDiskPoolDirectory(dirname(disk));
        }
        return;
      }
      await verify(backup, original);
      if (source.bytes > original.bytes)
        throw Error('vm_resign_system_disk_size');
      await source.copyTo(staging, signal);
      const file = await open(staging, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        await file.truncate(original.bytes);
      } finally {
        await file.close();
      }
      await verify(
        staging,
        { bytes: source.bytes, sha256: source.sha256 },
        original.bytes,
      );
      await syncFile(staging);
      await guard();
      await rename(staging, disk);
      await syncDiskPoolDirectory(dirname(disk));
    },
    async clearStaging() {
      await rm(staging, { force: true });
      await syncDiskPoolDirectory(dirname(disk));
    },
    async discardVerifiedBackup(
      expected: SystemDiskProof,
      guard: () => Promise<void>,
    ) {
      if (await exists(backup)) {
        const before = await lstat(backup, { bigint: true });
        await verify(backup, expected);
        await guard();
        signal.throwIfAborted();
        const after = await lstat(backup, { bigint: true });
        if (
          after.dev !== before.dev ||
          after.ino !== before.ino ||
          after.ctimeNs !== before.ctimeNs
        )
          throw Error('vm_resign_system_disk_identity');
        await rm(backup);
      }
      await syncDiskPoolDirectory(dirname(backup));
    },
    async discardBackup() {
      await rm(backup, { force: true });
      await syncDiskPoolDirectory(dirname(disk));
    },
  };
}
