import { Buffer } from 'node:buffer';
import { realpath } from 'node:fs/promises';
import { PersonVmError } from './contract.ts';
import { hostEnvironment, runCommand, type CommandRunner } from './process.ts';

export type MountedEncryptedImage = {
  'image-path': string;
  'system-entities'?: { 'mount-point'?: string }[];
};

export interface EncryptedDiskPlatform {
  readonly suffix: string;
  readonly allocationBandBytes: bigint;
  readonly maintenanceMountInDiskRoot?: boolean;
  images(signal: AbortSignal): Promise<MountedEncryptedImage[]>;
  create(
    path: string,
    vmId: string,
    capacityGiB: number,
    key: Buffer,
    signal: AbortSignal,
  ): Promise<void>;
  verifyKey(path: string, key: Buffer, signal: AbortSignal): Promise<void>;
  attach(
    path: string,
    mount: string,
    writable: boolean,
    key: Buffer,
    signal: AbortSignal,
  ): Promise<void>;
  detach(path: string, mount: string, signal: AbortSignal): Promise<void>;
  detachResidue?(
    path: string,
    mount: string,
    signal: AbortSignal,
  ): Promise<void>;
}

export function apfsDiskPlatform(
  root: string,
  run: CommandRunner = runCommand,
): EncryptedDiskPlatform {
  const env = hostEnvironment(root);
  const image = (args: string[], signal: AbortSignal, input?: Buffer) =>
    run({ executable: '/usr/bin/hdiutil', args, env, signal, input });
  const parse = async (plist: string, signal: AbortSignal) =>
    JSON.parse(
      await run({
        executable: '/usr/bin/plutil',
        args: ['-convert', 'json', '-o', '-', '-'],
        env,
        signal,
        input: Buffer.from(plist),
      }),
    );
  return {
    suffix: '.sparseimage',
    // Single-file UDSP allocation increments.
    allocationBandBytes: 1024n * 1024n,
    async images(signal) {
      const result = await parse(
        await image(['info', '-plist'], signal),
        signal,
      );
      return result?.images;
    },
    async create(path, vmId, capacityGiB, key, signal) {
      await image(
        [
          'create',
          '-size',
          `${capacityGiB}g`,
          '-fs',
          'APFS',
          '-volname',
          `AllRice-${vmId}`,
          '-type',
          'SPARSE',
          '-encryption',
          'AES-256',
          '-stdinpass',
          path,
        ],
        signal,
        key,
      );
    },
    async verifyKey(path, key, signal) {
      const result = await parse(
        await image(['imageinfo', path, '-stdinpass', '-plist'], signal, key),
        signal,
      );
      // imageinfo exits successfully on a plain image, ignoring the key.
      if (result?.Properties?.Encrypted !== true)
        throw new PersonVmError('PROVIDER_FAILED');
    },
    async attach(path, mount, writable, key, signal) {
      await image(
        [
          'attach',
          path,
          ...(writable ? [] : ['-readonly']),
          '-stdinpass',
          '-nobrowse',
          '-mountpoint',
          mount,
        ],
        signal,
        key,
      );
    },
    async detach(_path, mount, signal) {
      await image(['detach', mount], signal);
    },
    async detachResidue(path, _mount, signal) {
      const inventory = await parse(
        await image(['info', '-plist'], signal),
        signal,
      );
      if (!Array.isArray(inventory?.images))
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      const canonical = await realpath(path);
      const candidates = [];
      for (const entry of inventory.images) {
        const filename = entry?.['image-path'];
        if (typeof filename !== 'string')
          throw new PersonVmError('CLEANUP_INCOMPLETE');
        const observed = await realpath(filename).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          },
        );
        if (observed === canonical) candidates.push(entry);
      }
      if (!candidates.length) return;
      const entities = candidates[0]?.['system-entities'];
      const device = entities?.[0]?.['dev-entry'];
      // An attachment may survive interruption before hdiutil mounts it.
      // Never detach an image mounted away from the operation's own point.
      if (
        candidates.length !== 1 ||
        !Array.isArray(entities) ||
        entities.some((entity) => !entity || entity['mount-point']) ||
        typeof device !== 'string' ||
        !/^\/dev\/disk[0-9]+$/.test(device)
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await image(['detach', device], signal);
    },
  };
}

/** The Worker has no mount privileges. The installed helper accepts only
 * account images and mount points under its root-owned installation policy. */
export function luksXfsDiskPlatform(
  root: string,
  run: CommandRunner = runCommand,
): EncryptedDiskPlatform {
  const call = (args: string[], signal: AbortSignal, key?: Buffer) =>
    run({
      executable: '/usr/bin/sudo',
      args: ['-n', '--', '/usr/local/libexec/allrice-storage-linux', ...args],
      env: hostEnvironment(root),
      signal,
      // The common key store terminates the APFS passphrase with NUL.
      input: key?.subarray(0, -1),
    });
  return {
    suffix: '.luks.img',
    // Conservatively budget dm-crypt/XFS metadata and underlying allocation.
    allocationBandBytes: 1024n * 1024n,
    maintenanceMountInDiskRoot: true,
    async images(signal) {
      const result: unknown = JSON.parse(await call(['inventory'], signal));
      if (!Array.isArray(result)) throw new PersonVmError('CLEANUP_INCOMPLETE');
      return result;
    },
    async create(path, _vmId, capacityGiB, key, signal) {
      await call(['create', path, String(capacityGiB)], signal, key);
    },
    async verifyKey(path, key, signal) {
      await call(['verify-key', path], signal, key);
    },
    async attach(path, mount, writable, key, signal) {
      await call(
        [writable ? 'mount' : 'mount-readonly', path, mount],
        signal,
        key,
      );
    },
    async detach(path, mount, signal) {
      await call(['unmount', path, mount], signal);
    },
    async detachResidue(path, mount, signal) {
      await call(['unmount-residue', path, mount], signal);
    },
  };
}
