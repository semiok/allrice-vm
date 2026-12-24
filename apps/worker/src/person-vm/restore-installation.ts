/** Isolated stopped-host restore command. Only signed media reaches this call. */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  closeDatabase,
  getDatabase,
  readInstalledRelease,
} from '@allrice/database';
import { UuidSchema } from '@allrice/contracts';
import {
  ACCOUNT_WORK_DISK_NAME,
  createPersonVmResignSwitchover,
  readPersonVmWorkDiskFile,
  rebindRestoredDiskInventory,
  rebindRestoredReadonlyReference,
  type SavedWorkDisk,
} from '@allrice/person-vm';
import { assertNoPreviousWorker } from './production-upgrade-fence.js';
import { parseProductionHostConfiguration } from './production-config.js';
import { stoppedDiskDigest, readStoppedVmSeal, hashStoppedWorkDisk, readStoppedNativeName } from './stopped-launch-files.js';

const installationRoot = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
async function restore(operationId: string) {
  const release = await readInstalledRelease(installationRoot);
  const { configuration } = parseProductionHostConfiguration(release.configuration, release.employeePortSlots);
  const sql = getDatabase();
  const signal = AbortSignal.timeout(12 * 60 * 60_000);
  const assertStopped = async (vmId?: string) => {
    signal.throwIfAborted();
    await assertNoPreviousWorker(configuration.disk.root, signal, vmId
      ? { vmId, nativeBinary: configuration.native.binary }
      : undefined);
    const [result] = await sql<{ live: boolean }[]>`
      select exists (select 1 from pg_stat_activity
        where datname=current_database() and pid<>pg_backend_pid() and backend_type='client backend')
        or exists (select 1 from person_virtual_machines
          where lease_owner is not null or egress_receipt is not null or phase in ('starting','running'))
        or exists (select 1 from allrice_d_entry_account_hosts where phase <> 'stopped') live
    `;
    if (result?.live !== false) throw Error('OPS_RESTORE_WRITER_UNCONFIRMED');
  };
  await assertStopped();
  const disks = await sql<{
    vmId: string;
    personId: string;
    organizationId: string;
    tier: 'warm' | 'cold';
    nativeCreated: boolean;
  }[]>`
    select vm_id "vmId",person_id "personId",organization_id "organizationId",
      disk_tier tier,native_created "nativeCreated"
    from person_virtual_machines where disk_retained order by vm_id
  `;
  const { runtime, formal } = await rebindRestoredDiskInventory(
    configuration.disk, disks.map(({ vmId, tier }) => ({ vmId, tier })),
    signal, assertStopped,
  );
  const resign = createPersonVmResignSwitchover(runtime);
  const controlsHost = configuration.native.readonlyCommandMemoryDirectory.hostDirectory;
  let rebound = 0;
  for (const { vmId, personId, organizationId, tier, nativeCreated } of disks) {
    if (!nativeCreated) continue;
    const custody = formal.get(vmId)!;
    const oldBacking = custody.original.version === 1
      ? { device: custody.original.device, inode: custody.original.inode }
      : { volumeUuid: custody.original.volumeUuid, inode: custody.original.inode };
    const initial = await runtime.withReleaseReadOnlyMount({ vmId, tier }, signal, async (mount) => {
      const originalBytes = await readStoppedVmSeal(mount);
      const original = JSON.parse(originalBytes.toString());
      const saved = original.launch?.workDisk as SavedWorkDisk | undefined;
      if (original.vmId !== vmId || original.personId !== personId ||
          original.organizationId !== organizationId || !saved ||
          (!isDeepStrictEqual(saved.accountImage, oldBacking) &&
            !(custody.original.version === 2 && custody.original.legacyDevice &&
              isDeepStrictEqual(saved.accountImage, {
                device: custody.original.legacyDevice, inode: custody.original.inode,
              }))))
        throw Error('OPS_RESTORE_VM_IDENTITY_UNCONFIRMED');
      const file = await readPersonVmWorkDiskFile(mount, signal);
      const restored = {
        hostPath: join(configuration.disk.root, 'mounts', vmId, ACCOUNT_WORK_DISK_NAME),
        inode: file.inode,
        accountImage: custody.imageReceipt,
      };
      return {
        originalDigest: stoppedDiskDigest(originalBytes), original, saved, restored,
        applied: rebindRestoredReadonlyReference(original, { original: saved, restored }),
        workDigest: await hashStoppedWorkDisk(mount, signal),
      };
    });
    const result = await resign.apply({
      phase: 'stopped',
      transition: 'restore-rebind',
      operationId,
      scope: { vmId, personId, organizationId },
      tier,
      originalDigest: initial.originalDigest,
      imageInode: custody.imageReceipt.inode,
      signal,
      assertStopped: () => assertStopped(vmId),
      readNativeName: (mount) => readStoppedNativeName(mount, vmId),
      async readStorage(mount) {
        const workDigest = await hashStoppedWorkDisk(mount, signal);
        if (workDigest !== initial.workDigest) throw Error('OPS_RESTORE_WORK_DISK_CHANGED');
        return { storageDigest: workDigest, workDigest };
      },
      original: {
        controlsHost,
        async verify(reference) {
          if (!isDeepStrictEqual(reference, initial.original))
            throw Error('OPS_RESTORE_ORIGINAL_SEAL_CHANGED');
        },
      },
      candidate: {
        controlsHost,
        async prepare() { return initial.applied; },
        async verify(reference) {
          if (!isDeepStrictEqual(reference, initial.applied))
            throw Error('OPS_RESTORE_CANDIDATE_SEAL_CHANGED');
        },
      },
    });
    if (result.status !== 'applied' && !isDeepStrictEqual(initial.original, initial.applied))
      throw Error('OPS_RESTORE_REBIND_UNCONFIRMED');
    rebound++;
  }
  return { operationId, disks: disks.length, rebound };
}

try {
  console.info(JSON.stringify(await restore(UuidSchema.parse(process.argv.at(2)))));
} catch (error) {
  console.error(error instanceof Error && error.message.startsWith('OPS_')
    ? error.message : 'OPS_RESTORE_REBIND_UNCONFIRMED');
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
