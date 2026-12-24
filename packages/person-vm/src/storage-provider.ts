import type { AccountWorkDiskTemplate } from './account-work-disk.ts';
import type { DiskPoolSlot } from './disk-pool-ledger.ts';
import { FilePersonVmDiskPool } from './disk-pool-macos.ts';
import type { DiskPoolPlatform } from './disk-pool-platform.ts';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  LuksPersonVmDisk,
  type EncryptedPersonVmDisk,
  type EncryptedPersonVmDiskOptions,
  type PersonDisk,
  type PersonVmDiskPort,
} from './encrypted-disk.ts';
import { PersonVmError } from './contract.ts';
import type { PublicImageCache } from './image-cache.ts';

export type PersonVmStoragePlatform = 'macos' | 'linux-luks-xfs';

export function supportsPersonVmStoragePlatform(
  platform: PersonVmStoragePlatform,
) {
  return platform === 'macos'
    ? process.platform === 'darwin'
    : process.platform === 'linux' && process.arch === 'arm64';
}
export type PersonVmDiskDescriptor = {
  path: string;
  disk: PersonDisk;
};

export interface PersonVmDiskMaintenancePort extends Pick<
  EncryptedPersonVmDisk,
  | 'verifyOffline'
  | 'withReleaseReadOnlyMount'
  | 'withResignMount'
  | 'inspectWorkDiskObject'
> {
  describe(disk: PersonDisk): PersonVmDiskDescriptor;
}

export interface DiskInventoryPort {
  enumerateFormalDisks(
    signal: AbortSignal,
  ): Promise<readonly PersonVmDiskDescriptor[]>;
  verifyStockInventory(
    slots: readonly DiskPoolSlot[],
    signal: AbortSignal,
  ): Promise<boolean>;
}

export interface PersonVmStorageProvider {
  runtime: Required<PersonVmDiskPort>;
  maintenance: PersonVmDiskMaintenancePort;
  inventory: DiskInventoryPort;
  pool?: DiskPoolPlatform;
}

export function createPersonVmStorageProvider(
  options: Omit<EncryptedPersonVmDiskOptions, 'keys'> & {
    keyRoot: string;
    platform?: PersonVmStoragePlatform;
    preprovision?: { enabled: boolean; platform?: PersonVmStoragePlatform };
  },
  cache?: Readonly<{
    image: string;
    imageCache: PublicImageCache;
    workTemplate?: AccountWorkDiskTemplate;
  }>,
) {
  const platform = options.platform ?? 'macos';
  const createDisk = (input: EncryptedPersonVmDiskOptions) =>
    platform === 'linux-luks-xfs'
      ? new LuksPersonVmDisk(input)
      : new ApfsPersonVmDisk(input);
  if (
    options.preprovision?.enabled &&
    options.preprovision.platform !== platform
  )
    throw new PersonVmError('PROVIDER_FAILED');
  const keys = new FilePersonVmKeyStore(options.keyRoot);
  const runtime = createDisk({ ...options, keys });
  const describe = (disk: PersonDisk) => ({
    disk,
    path: runtime.imagePath(disk),
  });
  const pool =
    cache &&
    new FilePersonVmDiskPool({
      ...options,
      keys,
      disk: runtime,
      createDisk,
      ...cache,
    });
  return {
    runtime,
    pool,
    maintenance: {
      describe,
      verifyOffline: runtime.verifyOffline.bind(runtime),
      withReleaseReadOnlyMount: runtime.withReleaseReadOnlyMount.bind(runtime),
      withResignMount: runtime.withResignMount.bind(runtime),
      inspectWorkDiskObject: runtime.inspectWorkDiskObject.bind(runtime),
    },
    inventory: {
      async enumerateFormalDisks(signal: AbortSignal) {
        const results = [];
        for (const vmId of await runtime.listFormalDiskIds(signal)) {
          const current = await runtime.inspect(vmId, signal);
          if (current.state !== 'ready')
            throw new PersonVmError('CLEANUP_INCOMPLETE');
          results.push(describe(current.disk));
        }
        return results;
      },
      verifyStockInventory(
        slots: readonly DiskPoolSlot[],
        signal: AbortSignal,
      ) {
        return FilePersonVmDiskPool.verifyStockInventory(
          { ...options, createDisk },
          slots,
          signal,
        );
      },
    },
  } satisfies PersonVmStorageProvider;
}
