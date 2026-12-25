/** Isolated stopped-host restore command. Only authorized, signed media reaches this call. */
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  closeDatabase,
  getDatabase,
  readInstalledRelease,
  readRestoreArtifactProof,
  restoreHostLayout,
  RestoreHostLayoutSchema,
} from '@allrice/database';
import { UuidSchema } from '@allrice/contracts';
import {
  ACCOUNT_WORK_DISK_NAME,
  assertRestorableCatalog,
  checkedPersonVmLaunchProfile,
  createPersonVmResignSwitchover,
  createRetainedGuestArtifactVerifier,
  readPersonVmWorkDiskFile,
  observeRestoredRootDisk,
  rebindRestoredRootDisk,
  rebindRestoredMicrosandboxConfig,
  observeRestoredMicrosandboxConfig,
  type RestoredDiskDocumentProof,
  readRestoredDiskJournal,
  rebindRestoredDiskInventory,
  rebindRestoredReadonlyReference,
  recordRestoredDiskJournal,
  type PersonVmResignRequest,
  type ReadOnlyVolume,
  type SavedWorkDisk,
} from '@allrice/person-vm';
import { assertNoPreviousWorker } from './production-upgrade-fence.js';
import { parseProductionHostConfiguration } from './production-config.js';
import {
  stoppedDiskDigest,
  readStoppedVmSeal,
  hashStoppedWorkDisk,
  readStoppedNativeName,
} from './stopped-launch-files.js';

const installationRoot = fileURLToPath(
  new URL('../../../../', import.meta.url),
).replace(/\/$/, '');
const uncertain = () => Error('OPS_RESTORE_VM_IDENTITY_UNCONFIRMED');
type Seal = {
  version: 3 | 4;
  vmId: string;
  personId: string;
  organizationId: string;
  launch: {
    workDisk: SavedWorkDisk;
    imageRef: string;
    imageDigest: string;
    platform: 'linux/arm64';
    memoryMiB: number;
    readOnlyVolumes: readonly (ReadOnlyVolume & { hostPath: string })[];
  };
};
type Evidence = {
  original: Seal;
  originalDigest: string;
  workDigest: string;
  restored: SavedWorkDisk;
  rootDisk: RestoredDiskDocumentProof;
  microsandbox: RestoredDiskDocumentProof;
};

async function restore(
  operationId: string,
  journalRoot: string,
  layoutFile: string,
  verifyOnly: boolean,
) {
  const release = await readInstalledRelease(installationRoot);
  const { configuration } = parseProductionHostConfiguration(
    release.configuration,
    release.employeePortSlots,
  );
  const sourceLayout = RestoreHostLayoutSchema.parse(
    JSON.parse(await readFile(layoutFile, 'utf8')),
  );
  const projected = restoreHostLayout(release.configuration);
  const proof = await readRestoreArtifactProof(release.configuration);
  const targetLayout = { ...projected, artifactProof: proof };
  if (!sourceLayout.artifactProof) {
    if (!isDeepStrictEqual(sourceLayout, projected))
      throw Error('OPS_RESTORE_SOURCE_ARTIFACT_PROOF_REQUIRED');
    sourceLayout.artifactProof = proof;
  }
  const sql = getDatabase();
  const signal = AbortSignal.timeout(12 * 60 * 60_000);
  const assertPhysicalStopped = (vmId?: string) =>
    assertNoPreviousWorker(
      configuration.disk.root,
      signal,
      vmId ? { vmId, nativeBinary: configuration.native.binary } : undefined,
    );
  const assertStopped = async () => {
    signal.throwIfAborted();
    await assertPhysicalStopped();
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
  const disks = await sql<
    {
      vmId: string;
      personId: string;
      organizationId: string;
      tier: 'warm' | 'cold';
      nativeCreated: boolean;
    }[]
  >`
    select vm_id "vmId",person_id "personId",organization_id "organizationId",
      disk_tier tier,native_created "nativeCreated"
    from person_virtual_machines where disk_retained order by vm_id
  `;
  const { native } = configuration;
  function nativeLayout(vmId: string) {
    if (!sourceLayout.microsandbox)
      throw Error('OPS_RESTORE_SOURCE_MICROSANDBOX_LAYOUT_REQUIRED');
    return {
      sourceMount: join(sourceLayout.diskRoot, 'mounts', vmId),
      targetMount: join(targetLayout.diskRoot, 'mounts', vmId),
      source: sourceLayout.microsandbox,
      target: native,
    };
  }
  const byId = new Map(disks.map((disk) => [disk.vmId, disk]));
  const verifiers = new Map<
    string,
    ReturnType<typeof createRetainedGuestArtifactVerifier>
  >();
  function verifier(original: Seal) {
    const { imageRef, imageDigest, platform, memoryMiB, readOnlyVolumes } =
      original.launch;
    const profile = checkedPersonVmLaunchProfile({
      imageRef,
      imageDigest,
      platform,
      memoryMiB,
      readOnlyVolumes: readOnlyVolumes.map((volume) => {
        const content = { ...volume };
        Reflect.deleteProperty(content, 'hostPath');
        return content;
      }),
    });
    const key = JSON.stringify(profile);
    const seen = verifiers.get(key);
    if (seen) return seen;
    const launch = native.accountLaunch;
    if (!launch || profile.imageRef !== native.image) throw uncertain();
    const verify = createRetainedGuestArtifactVerifier({
      image: native.image,
      directory: native.readonlyDshDirectory,
      disk: native.readonlyDshRuntimeDisk,
      controls: native.readonlyCommandMemoryDirectory,
      launch: {
        artifactRoot: launch.artifactRoot,
        probeSha256: launch.probeSha256,
        industryArtifactRoot: launch.industryArtifactRoot,
        resolveProfile: () => profile,
      },
    });
    verifiers.set(key, verify);
    return verify;
  }
  const evidencePath = (vmId: string) =>
    join(journalRoot, UuidSchema.parse(vmId) + '.json');
  function replacement(evidence: Evidence) {
    return rebindRestoredReadonlyReference(evidence.original, {
      original: evidence.original.launch.workDisk,
      restored: evidence.restored,
      layouts: { original: sourceLayout, restored: targetLayout },
    });
  }
  const { runtime, formal } = await rebindRestoredDiskInventory(
    configuration.disk,
    disks.map(({ vmId, tier }) => ({ vmId, tier })),
    signal,
    assertStopped,
    {
      operationId,
      journalRoot,
      verifyOnly,
      async prepareFormal({ vmId }, custody) {
        const disk = byId.get(vmId)!;
        await assertPhysicalStopped(vmId);
        await custody.withOriginalMount(async (mount) => {
          // An interrupted system-disk replacement is not an offline source
          // snapshot, even if one of its artifact references parses.
          const pending = await lstat(
            join(mount, 'microsandbox', '.allrice-dsh-system-disk-pending'),
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (pending) throw uncertain();
          if (!disk.nativeCreated) return;
          const bytes = await readStoppedVmSeal(mount);
          const original: Seal = JSON.parse(bytes.toString());
          const saved = original.launch?.workDisk;
          const prior = custody.original;
          const oldBacking =
            prior.version === 1
              ? { device: prior.device, inode: prior.inode }
              : { volumeUuid: prior.volumeUuid, inode: prior.inode };
          const file = await readPersonVmWorkDiskFile(mount, signal);
          if (
            original.vmId !== vmId ||
            original.personId !== disk.personId ||
            original.organizationId !== disk.organizationId ||
            ![3, 4].includes(original.version) ||
            !saved ||
            saved.inode !== file.inode ||
            (!isDeepStrictEqual(saved.accountImage, oldBacking) &&
              !(
                prior.version === 2 &&
                prior.legacyDevice &&
                isDeepStrictEqual(saved.accountImage, {
                  device: prior.legacyDevice,
                  inode: prior.inode,
                })
              ))
          )
            throw uncertain();
          const layout = nativeLayout(vmId);
          const evidence: Evidence = {
            original,
            originalDigest: stoppedDiskDigest(bytes),
            restored: {
              hostPath: join(
                targetLayout.diskRoot,
                'mounts',
                vmId,
                ACCOUNT_WORK_DISK_NAME,
              ),
              inode: file.inode,
              accountImage: custody.imageReceipt,
            },
            workDigest: await hashStoppedWorkDisk(mount, signal),
            rootDisk: await observeRestoredRootDisk(
              mount,
              disk,
              layout,
              signal,
            ),
            microsandbox: await observeRestoredMicrosandboxConfig(
              mount,
              vmId,
              layout,
              signal,
            ),
          };
          const candidate = replacement(evidence);
          await verifier(original)(candidate, disk, signal, {
            reference: evidence.restored,
          });
          await assertRestorableCatalog({
            mount,
            name: await readStoppedNativeName(mount, vmId),
            scope: disk,
            original,
            replacement: candidate,
            sourceControls: sourceLayout.controlsHost,
            targetControls: targetLayout.controlsHost,
          });
          await recordRestoredDiskJournal(evidencePath(vmId), evidence);
        });
      },
    },
  );
  const resign = createPersonVmResignSwitchover(runtime);
  let rebound = 0;
  for (const { vmId, personId, organizationId, tier, nativeCreated } of disks) {
    if (!nativeCreated) continue;
    const evidence = await readRestoredDiskJournal<Evidence>(
      evidencePath(vmId),
    );
    const custody = formal.get(vmId)!;
    if (
      !evidence?.rootDisk ||
      !evidence.microsandbox ||
      !isDeepStrictEqual(evidence.restored.accountImage, custody.imageReceipt)
    )
      throw uncertain();
    const scope = { vmId, personId, organizationId };
    const layout = nativeLayout(vmId);
    const assertStopped = () => assertPhysicalStopped(vmId);
    const { rootDisk, microsandbox } = evidence;
    async function rebindDocuments(mount: string, verifyOnly: boolean) {
      const options = { mount, layout, signal, verifyOnly, assertStopped };
      await rebindRestoredRootDisk({ ...options, scope, proof: rootDisk });
      await rebindRestoredMicrosandboxConfig({
        ...options,
        vmId,
        proof: microsandbox,
      });
    }
    const changed = [rootDisk, microsandbox].some(
      ({ original, rebound }) => original !== rebound,
    );
    if (changed && !verifyOnly) {
      await assertPhysicalStopped(vmId);
      await runtime.withResignMount(
        { vmId, tier },
        operationId,
        true,
        signal,
        async (mount, _image, backing) => {
          if (
            backing.volumeUuid !== custody.imageReceipt.volumeUuid ||
            backing.inode !== custody.imageReceipt.inode
          )
            throw uncertain();
          await rebindDocuments(mount, false);
        },
      );
    }
    const candidate = replacement(evidence);
    const verify = verifier(evidence.original);
    const request: PersonVmResignRequest = {
      phase: 'stopped',
      transition: 'restore-rebind',
      operationId,
      scope,
      tier,
      originalDigest: evidence.originalDigest,
      imageInode: custody.imageReceipt.inode,
      signal,
      assertStopped,
      readNativeName: (mount) => readStoppedNativeName(mount, vmId),
      async readStorage(mount) {
        await rebindDocuments(mount, true);
        const work = await readPersonVmWorkDiskFile(mount, signal);
        const workDigest = await hashStoppedWorkDisk(mount, signal);
        if (
          work.inode !== evidence.restored.inode ||
          workDigest !== evidence.workDigest
        )
          throw Error('OPS_RESTORE_WORK_DISK_CHANGED');
        return { storageDigest: workDigest, workDigest };
      },
      original: {
        controlsHost: sourceLayout.controlsHost,
        async verify(reference) {
          if (!isDeepStrictEqual(reference, evidence.original))
            throw uncertain();
        },
      },
      candidate: {
        controlsHost: targetLayout.controlsHost,
        async prepare() {
          return candidate;
        },
        async verify(reference) {
          await verify(reference, scope, signal, {
            reference: evidence.restored,
          });
        },
      },
    };
    const result = verifyOnly
      ? await resign.prepare(request)
      : await resign.apply(request);
    if (
      ('stagePending' in result && result.stagePending) ||
      !result.intent ||
      (result.status !== 'applied' &&
        (result.status !== 'original' ||
          !isDeepStrictEqual(result.intent.original, result.intent.candidate)))
    )
      throw Error('OPS_RESTORE_REBIND_UNCONFIRMED');
    rebound++;
  }
  await assertStopped();
  return { operationId, disks: disks.length, rebound };
}

if (process.argv[2] === '--protocol') {
  console.info('allrice-restore-rebind-v4');
} else {
  try {
    if (
      process.argv.length > 6 ||
      (process.argv[5] && process.argv[5] !== '--verify-only')
    )
      throw Error('OPS_RESTORE_ARGUMENT_INVALID');
    console.info(
      JSON.stringify(
        await restore(
          UuidSchema.parse(process.argv.at(2)),
          process.argv[3]!,
          process.argv[4]!,
          process.argv[5] === '--verify-only',
        ),
      ),
    );
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith('OPS_')
        ? error.message
        : 'OPS_RESTORE_REBIND_UNCONFIRMED',
    );
    process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}
