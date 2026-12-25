import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { materialsSciencePackRelease as science } from '@allrice/contracts';
import { installationAllows } from '@allrice/contracts/deployment';
import {
  readOrganizationIndustryLaunch,
  type getDatabase,
} from '@allrice/database';
import {
  ACCOUNT_WORK_DISK_NAME,
  checkedPersonVmLaunchProfile,
  createPersonVmResignSwitchover,
  createRetainedGuestArtifactVerifier,
  industryVolumeGuestMount,
  inspectStoppedIndustryResignCatalog,
  PersonVmError,
  readPersonVmWorkDiskFile,
  type PersonVmDiskMaintenancePort,
  type PersonVmLaunchProfile,
  type PersonVmResignRequest,
  type ReadOnlyVolume,
  type SavedWorkDisk,
  type VmRecord,
} from '@allrice/person-vm';
import type { ProductionHostConfiguration } from './production-config.js';
import type { SealedIndustryLaunchPolicy } from './production-launch-profile.js';
import { assertNoPreviousWorker } from './production-upgrade-fence.js';
import {
  hashStoppedWorkDisk,
  readStoppedNativeName,
  readStoppedVmSeal,
  stoppedDiskDigest,
} from './stopped-launch-files.js';

function retryable() {
  return new PersonVmError('RUNTIME_NOT_READY');
}

function operationId(input: unknown) {
  const hex = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    'a' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function createProductionIndustryLaunch(input: {
  database: ReturnType<typeof getDatabase>;
  platform: PersonVmLaunchProfile;
  industry: SealedIndustryLaunchPolicy | undefined;
  configuration: ProductionHostConfiguration;
  maintenance: PersonVmDiskMaintenancePort;
}) {
  const { platform, configuration, maintenance } = input;
  const native = configuration.native;
  const launch = native.accountLaunch;
  const template = input.industry?.industryProfiles.find(
    (profile) =>
      profile.readOnlyVolumes.length === science.volumes.length &&
      science.volumes.every((volume) =>
        profile.readOnlyVolumes.some(
          (artifact) =>
            artifact.artifactId === volume.artifactId &&
            artifact.role === volume.role &&
            artifact.digest === volume.digest,
        ),
      ),
  );
  const retiredVolumes: ReadOnlyVolume[] = science.volumes.map(
    ({ artifactId, digest, role }) => ({
      artifactId,
      digest,
      role,
      guestMount: industryVolumeGuestMount(role, artifactId),
      kind: 'disk',
      format: 'raw',
      fsType: 'ext4',
      mode: 'ro',
    }),
  );
  const installed = installationAllows('materialsScience');
  if (installed && (!template || !launch)) throw retryable();
  const database = input.database;
  const lookup = (
    organizationId: string,
    sql: Parameters<typeof readOrganizationIndustryLaunch>[0] = database,
    lockOrganization = false,
  ) =>
    installed
      ? readOrganizationIndustryLaunch(
          sql,
          organizationId,
          science.packId,
          lockOrganization,
        )
      : Promise.resolve(null);
  const scopes = new AsyncLocalStorage<{
    organizationId: string;
    evidence: Awaited<ReturnType<typeof lookup>>;
    profile: PersonVmLaunchProfile;
  }>();
  const selected = (organizationId: string) => {
    const scope = scopes.getStore();
    if (scope?.organizationId !== organizationId) return undefined;
    return scope;
  };
  const resolve = (organizationId: string) =>
    selected(organizationId)?.profile ?? platform;
  function scienceProfile(memory: number) {
    if (
      !template ||
      !science.supportedMemoryTiersMiB.some((tier) => tier === memory)
    )
      throw retryable();
    return checkedPersonVmLaunchProfile({ ...template, memoryMiB: memory });
  }
  function verifier(profile: PersonVmLaunchProfile) {
    if (!launch) throw retryable();
    return createRetainedGuestArtifactVerifier({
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
  }
  const resign = createPersonVmResignSwitchover(maintenance);
  return {
    resolve,
    maximumMemoryMiB: installed
      ? Math.max(platform.memoryMiB, ...science.supportedMemoryTiersMiB)
      : platform.memoryMiB,
    async withLaunchProfile<T>(
      organizationId: string,
      signal: AbortSignal,
      work: () => Promise<T>,
    ) {
      if (selected(organizationId)) return work();
      const evidence = await lookup(organizationId);
      signal.throwIfAborted();
      if (
        evidence?.enabled &&
        (evidence.pack_version !== science.contentVersion ||
          evidence.release_digest !== science.releaseDigest)
      )
        throw retryable();
      const profile = evidence?.enabled
        ? scienceProfile(evidence.memory_tier_mib)
        : platform;
      return scopes.run({ organizationId, evidence, profile }, work);
    },
    async assertCurrent(
      organizationId: string,
      signal: AbortSignal,
      sql: Parameters<typeof readOrganizationIndustryLaunch>[0],
    ) {
      const scope = selected(organizationId);
      if (
        !scope ||
        !isDeepStrictEqual(
          scope.evidence,
          await lookup(organizationId, sql, true),
        )
      )
        throw retryable();
      signal.throwIfAborted();
    },
    async reconcileStoppedLaunch(
      row: VmRecord,
      signal: AbortSignal,
      assertStopped: () => Promise<void>,
    ) {
      const scope = selected(row.organizationId);
      if (!scope) throw retryable();
      const disk = { vmId: row.vmId, tier: row.diskTier };
      const prove = async () => {
        await assertStopped();
        await assertNoPreviousWorker(configuration.disk.root, signal, {
          vmId: row.vmId,
          nativeBinary: native.binary,
        });
      };
      const desired = scope.profile.readOnlyVolumes.length ? 4 : 3;
      const controlsHost = native.readonlyCommandMemoryDirectory.hostDirectory;
      const vmScope = {
        vmId: row.vmId,
        organizationId: row.organizationId,
        personId: row.personId,
      };
      const proof = await maintenance.withReleaseReadOnlyMount(
        disk,
        signal,
        async (mount, image, backing) => {
          const bytes = await readStoppedVmSeal(mount);
          const original = JSON.parse(bytes.toString());
          if (![3, 4].includes(original.version)) throw retryable();
          const change =
            original.version !== desired ||
            original.launch?.memoryMiB !== scope.profile.memoryMiB;
          const { volumeUuid, inode } = backing;
          let work: Promise<{ inode: string; digest: string }> | undefined;
          const measureWork = () =>
            (work ??= (async () => {
              await prove();
              const file = await readPersonVmWorkDiskFile(mount, signal);
              return {
                inode: file.inode,
                digest: await hashStoppedWorkDisk(mount, signal),
              };
            })());
          const catalog = await inspectStoppedIndustryResignCatalog({
            mount,
            nativeName: await readStoppedNativeName(mount, row.vmId),
            scope: vmScope,
            backing: { volumeUuid, inode },
            seal: bytes,
            controlsHost,
            signal,
            readWorkDigest: async () => (await measureWork()).digest,
          });
          if (!change && !catalog.interrupted) return;
          const workFile = await measureWork();
          const reference = {
            hostPath: join(
              configuration.disk.root,
              'mounts',
              row.vmId,
              ACCOUNT_WORK_DISK_NAME,
            ),
            inode: workFile.inode,
            accountImage: {
              volumeUuid: backing.volumeUuid,
              inode: backing.inode,
            },
          } satisfies SavedWorkDisk;
          return {
            image,
            catalog,
            change,
            work: { reference, legacyDevice: backing.legacyDevice },
            version: original.version,
            memoryMiB: original.launch?.memoryMiB,
            digest: stoppedDiskDigest(bytes),
            workDigest: workFile.digest,
          };
        },
        { assertResignStopped: prove },
      );
      if (!proof) return;
      const transition = desired === 4 ? 'industry-enable' : 'industry-disable';
      const retired = proof.version === 4 && !installed;
      if (
        retired &&
        (transition !== 'industry-disable' ||
          !science.supportedMemoryTiersMiB.some(
            (tier) => tier === proof.memoryMiB,
          ))
      )
        throw retryable();
      const original = verifier(
        proof.version === 3
          ? platform
          : retired
            ? { ...platform, memoryMiB: proof.memoryMiB }
            : scienceProfile(proof.memoryMiB),
      );
      const request = {
        phase: 'stopped',
        scope: vmScope,
        tier: row.diskTier,
        originalDigest: proof.digest,
        imageInode: proof.image.inode,
        signal,
        assertStopped: prove,
        readNativeName: (mount) => readStoppedNativeName(mount, row.vmId),
        async readStorage(mount) {
          const file = await readPersonVmWorkDiskFile(mount, signal);
          if (file.inode !== proof.work.reference.inode) throw retryable();
          const digest = await hashStoppedWorkDisk(mount, signal);
          if (digest !== proof.workDigest) throw retryable();
          return { storageDigest: digest, workDigest: digest };
        },
        original: {
          controlsHost,
          async verify(reference) {
            if (retired)
              await original.verifyRetiringIndustry(
                reference,
                row,
                signal,
                proof.work,
                retiredVolumes,
              );
            else await original(reference, row, signal, proof.work);
          },
        },
      } satisfies Omit<PersonVmResignRequest, 'operationId' | 'transition'>;
      if (proof.catalog.interrupted) {
        const restored = await resign.rollback({
          ...request,
          ...proof.catalog.interrupted,
        });
        if (restored.status !== 'original') throw retryable();
      }
      if (!proof.change) return;
      const candidate = verifier(scope.profile);
      const result = await resign.apply({
        ...request,
        transition,
        operationId: operationId([
          row.vmId,
          proof.digest,
          proof.workDigest,
          proof.catalog.mountDigest,
          transition,
          scope.profile.memoryMiB,
        ]),
        candidate: {
          controlsHost,
          prepare: (reference) =>
            candidate.prepareReplacement(
              reference,
              row,
              signal,
              proof.work,
              transition,
            ),
          async verify(reference) {
            await candidate(reference, row, signal, proof.work);
          },
        },
      });
      if (result.status !== 'applied') throw retryable();
    },
  };
}
