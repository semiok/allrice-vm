import { deploymentProfile } from '@allrice/contracts/deployment';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join, resolve } from 'node:path';
import { PersonVmError, type PersonVmBinding } from './contract.ts';
import {
  ACCOUNT_WORK_DISK_NAME,
  type PersonVmWorkDiskOwner,
} from './readonly-artifact.ts';

export type AccountWorkDiskTemplate = Readonly<{
  path: string;
  sha256: string;
}>;

export type AccountWorkDiskSeed = Readonly<{
  templateSha256: string;
  inode: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}>;

type CopyGuard = {
  checkpoint(): Promise<void>;
  beforeWrite(bytes: bigint): Promise<void>;
};

const chunkSize = 1024 ** 2;
const stagingName = '.allrice-work-4.1-staging';

function invalid(): never {
  throw new PersonVmError('PROVIDER_FAILED');
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function owner(s: BigIntStats, mode: bigint) {
  return (
    process.getuid &&
    (BigInt(process.getuid()) === s.uid ||
      (mode === 0o444n && s.uid === 0n && deploymentProfile() !== 'dev')) &&
    (s.mode & 0o7777n) === mode
  );
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return (
    sameFile(a, b) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function seedIdentity(
  info: BigIntStats,
  templateSha256: string,
): AccountWorkDiskSeed {
  return {
    templateSha256,
    inode: String(info.ino),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs),
  };
}

async function readImage(
  file: FileHandle,
  size: number,
  signal: AbortSignal,
  destination?: FileHandle,
  guard?: CopyGuard,
) {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(chunkSize);
  const zero = Buffer.alloc(chunkSize);
  let writeBytes = 0n;
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    if (guard) await guard.checkpoint();
    const { bytesRead } = await file.read(
      chunk,
      0,
      Math.min(chunk.length, size - offset),
      offset,
    );
    if (!bytesRead) invalid();
    const bytes = chunk.subarray(0, bytesRead);
    hash.update(bytes);
    // The source is a sparse disk image. Keep holes in each account copy.
    const populated = !bytes.equals(zero.subarray(0, bytesRead));
    if (populated) writeBytes += BigInt(bytesRead);
    if (destination && populated) {
      if (guard) await guard.beforeWrite(BigInt(bytes.length));
      for (let written = 0; written < bytesRead;) {
        signal.throwIfAborted();
        const result = await destination.write(
          bytes,
          written,
          bytesRead - written,
          offset + written,
        );
        if (!result.bytesWritten) invalid();
        written += result.bytesWritten;
      }
      if (guard) await destination.sync();
    }
    offset += bytesRead;
  }
  signal.throwIfAborted();
  return { sha256: hash.digest('hex'), writeBytes };
}

async function syncDirectory(path: string) {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** The release seal supplies a trusted digest of an empty ext4 template. It
 * must be checked again during copying because the pathname is long-lived. */
export function createAccountWorkDiskProvisioner(
  disk: PersonVmWorkDiskOwner['disk'],
  templateInput: AccountWorkDiskTemplate,
  capacityBytes: number,
) {
  const template = Object.freeze({ ...templateInput });
  if (
    !isAbsolute(template.path) ||
    resolve(template.path) !== template.path ||
    !/^[a-f0-9]{64}$/.test(template.sha256) ||
    !Number.isSafeInteger(capacityBytes) ||
    capacityBytes < chunkSize
  )
    invalid();

  async function withTemplate<T>(
    signal: AbortSignal,
    operation: (file: FileHandle, size: number) => Promise<T>,
  ) {
    signal.throwIfAborted();
    if ((await realpath(template.path)) !== template.path) invalid();
    const source = await open(
      template.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await source.stat({ bigint: true });
      if (
        !before.isFile() ||
        !owner(before, 0o444n) ||
        before.nlink !== 1n ||
        before.size < BigInt(chunkSize) ||
        before.size > BigInt(capacityBytes)
      )
        invalid();
      const magic = Buffer.alloc(2);
      const { bytesRead } = await source.read(magic, 0, 2, 1024 + 56);
      if (bytesRead !== 2 || magic.readUInt16LE() !== 0xef53) invalid();
      const result = await operation(source, Number(before.size));
      if (!sameVersion(before, await source.stat({ bigint: true }))) invalid();
      const named = await lstat(template.path, { bigint: true });
      if (!sameVersion(before, named) || !owner(named, 0o444n)) invalid();
      signal.throwIfAborted();
      return result;
    } finally {
      await source.close();
    }
  }

  async function mounted(vmId: string, mount: string, signal: AbortSignal) {
    const observation = disk.inspectAttachedMount
      ? await disk.inspectAttachedMount(vmId, signal)
      : await (async () => {
          const provisioned = await disk.inspect(vmId, signal);
          if (provisioned.state !== 'ready' || provisioned.disk.vmId !== vmId)
            return invalid();
          const mountState = await disk.inspectMount(provisioned.disk, signal);
          return mountState.state === 'unknown'
            ? mountState
            : { ...mountState, disk: provisioned.disk };
        })();
    if (
      observation.state !== 'attached' ||
      observation.disk.vmId !== vmId ||
      observation.mount !== mount ||
      (await realpath(mount)) !== mount ||
      !/^[0-9]+$/.test(observation.image.device) ||
      !/^[0-9]+$/.test(observation.image.inode)
    )
      return invalid();
    const directory = await lstat(mount, { bigint: true });
    if (!directory.isDirectory()) invalid();
    return { directory, image: observation.image };
  }

  async function prepare(
    vmId: string,
    mount: string,
    signal: AbortSignal,
    assertCurrent: () => Promise<void>,
    seed?: AccountWorkDiskSeed,
    copyGuard?: CopyGuard,
  ): Promise<AccountWorkDiskSeed> {
    await assertCurrent();
    const before = await mounted(vmId, mount, signal);
    const target = join(mount, ACCOUNT_WORK_DISK_NAME);
    const stage = join(mount, stagingName);
    const pending = join(stage, 'image');
    const staging = await statIfPresent(stage);
    if (
      staging &&
      (!staging.isDirectory() ||
        !owner(staging, 0o700n) ||
        staging.dev !== before.directory.dev ||
        (await realpath(stage)) !== stage ||
        (await readdir(stage)).some((entry) => entry !== 'image'))
    )
      invalid();

    const existing = await statIfPresent(target);
    const temporary = staging && (await statIfPresent(pending));
    if (
      temporary &&
      (!temporary.isFile() ||
        !owner(temporary, 0o600n) ||
        temporary.dev !== before.directory.dev ||
        (temporary.nlink !== 1n &&
          !(
            existing &&
            temporary.nlink === 2n &&
            sameFile(existing, temporary)
          )))
    )
      invalid();

    async function assertMountCurrent() {
      await assertCurrent();
      const actual = await mounted(vmId, mount, signal);
      if (
        !sameFile(before.directory, actual.directory) ||
        !isDeepStrictEqual(before.image, actual.image)
      )
        invalid();
      await assertCurrent();
      signal.throwIfAborted();
    }

    if (existing) {
      const linked = Boolean(temporary && sameFile(existing, temporary));
      const file = await open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const actual = await file.stat({ bigint: true });
        if (
          !actual.isFile() ||
          !owner(actual, 0o600n) ||
          !sameFile(actual, existing) ||
          actual.dev !== before.directory.dev ||
          actual.size > BigInt(capacityBytes) ||
          actual.nlink !== (linked ? 2n : 1n) ||
          // A bound, unchanged seed keeps its original template across releases.
          ((!seed ||
            staging ||
            !isDeepStrictEqual(
              seedIdentity(actual, seed.templateSha256),
              seed,
            )) &&
            (
              await readImage(
                file,
                Number(actual.size),
                signal,
                undefined,
                copyGuard,
              )
            ).sha256 !== template.sha256)
        )
          invalid();
        await assertMountCurrent();
        if (!sameVersion(actual, await lstat(target, { bigint: true })))
          invalid();
        // Recover the sole private link left by a lost process after publish.
        if (temporary) await unlink(pending);
        if (staging) await rmdir(stage);
        await syncDirectory(mount);
      } finally {
        await file.close();
      }
      return seedIdentity(
        await lstat(target, { bigint: true }),
        template.sha256,
      );
    }

    await assertMountCurrent();
    if (copyGuard) await copyGuard.beforeWrite(0n);
    if (temporary) await unlink(pending);
    if (!staging) await mkdir(stage, { mode: 0o700 });
    const output = await open(
      pending,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await withTemplate(signal, async (source, size) => {
        const { sha256 } = await readImage(
          source,
          size,
          signal,
          output,
          copyGuard,
        );
        if (sha256 !== template.sha256) invalid();
        await output.truncate(size);
        await output.sync();
      });
      await assertMountCurrent();
      const written = await output.stat({ bigint: true });
      if (
        written.dev !== before.directory.dev ||
        !owner(written, 0o600n) ||
        written.nlink !== 1n ||
        !sameVersion(written, await lstat(pending, { bigint: true }))
      )
        invalid();
      // link does not replace a pre-existing path. Both references are on
      // the verified encrypted volume even if the process exits here.
      if (copyGuard) await copyGuard.beforeWrite(0n);
      await link(pending, target);
      await unlink(pending);
      await rmdir(stage);
      await syncDirectory(mount);
      await assertMountCurrent();
    } finally {
      await output.close();
    }
    return seedIdentity(await lstat(target, { bigint: true }), template.sha256);
  }

  return {
    verifyTemplate(signal: AbortSignal) {
      return withTemplate(signal, async (file, size) => {
        const { sha256, writeBytes } = await readImage(file, size, signal);
        if (sha256 !== template.sha256) invalid();
        return writeBytes;
      });
    },

    seedAnonymous(
      ref: string,
      mount: string,
      signal: AbortSignal,
      guard: CopyGuard,
    ) {
      return prepare(ref, mount, signal, guard.checkpoint, undefined, guard);
    },

    /** Caller holds the physical startup lease and has proved native absence.
     * A seed comes only from the same bound APFS image and key's pool record. */
    async provision(
      binding: PersonVmBinding,
      mount: string,
      signal: AbortSignal,
      assertCurrent: () => Promise<void>,
      seed?: AccountWorkDiskSeed,
    ) {
      await prepare(binding.vmId, mount, signal, assertCurrent, seed);
    },
  };
}
