import { deploymentProfile } from '@allrice/contracts/deployment';
import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import { createProductionIndustryLaunch } from './production-industry-launch.js';
import { withDEntryAccountWorkDisk, type getDatabase } from '@allrice/database';
import {
  createPersonVmStorageProvider,
  supportsPersonVmStoragePlatform,
  MicrosandboxPersonVm,
  PersonVmError,
  assertLaunchImagePlatform,
  checkedPublicImageCache,
  createAccountWorkDiskProvisioner,
  createReadonlyVolumeResolver,
  type PersonVmLaunchProfile,
  type PersonVmWorkDiskOwner,
  type PersonVmDiskPoolOptions,
  readPublicImageFlatRoot,
} from '@allrice/person-vm';
import {
  createNamespaceCommandRunner,
  verifyNamespaceHost,
} from '@allrice/person-vm/namespace-runtime';
import { readVerifiedProductionPersonVmInputs } from './production-artifacts.js';
import { createProductionEgressInstallation } from './production-egress.js';
import {
  ProductionHostConfigurationUnavailable,
  type ProductionHostConfiguration,
} from './production-config.js';
import {
  assertProductionLaunchMemoryBudget,
  createProductionLaunchProfiles,
  selectLaunchImageCache,
} from './production-launch-profile.js';

export async function verifyProductionAccountLaunch(
  disk: PersonVmWorkDiskOwner['disk'],
  configuration: ProductionHostConfiguration,
  platformLaunch: PersonVmLaunchProfile,
  signal: AbortSignal,
) {
  const { accountLaunch, publicImageCache } = configuration.native;
  if (!accountLaunch || (!publicImageCache && !accountLaunch.imageProof))
    throw new ProductionHostConfigurationUnavailable();
  const { artifactRoot, probeSha256, imageProof, workTemplate } = accountLaunch;
  const provisioner = createAccountWorkDiskProvisioner(
    disk,
    workTemplate,
    configuration.disk.capacityGiB * 1024 ** 3,
  );
  await provisioner.verifyTemplate(signal);
  await createReadonlyVolumeResolver(artifactRoot, probeSha256)(
    platformLaunch,
    signal,
  );
  if (publicImageCache)
    checkedPublicImageCache(publicImageCache, platformLaunch.imageRef);
  else assertLaunchImagePlatform(platformLaunch, imageProof);
  return { artifactRoot, probeSha256, imageProof, provisioner };
}

/** Real inert provider construction only, not an installed Host or runtime.
 * Nothing boots or allocates a disk here. The final single-service composition
 * must pass this same platform snapshot to its shared admission host. */
export async function createProductionPersonVmProviders(
  signal: AbortSignal,
  reserve?: NonNullable<
    ConstructorParameters<typeof MicrosandboxPersonVm>[0]['restartMemory']
  >['reserve'],
  account?: {
    lane: 'account';
    database: ReturnType<typeof getDatabase>;
    finalizedJournalHighWater?: number | (() => number | undefined);
  },
) {
  const loaded = await readVerifiedProductionPersonVmInputs(signal);
  signal.throwIfAborted();
  const capacityEnabled =
    loaded.configuration.lifecycle.hostVmBudgetMiB !== undefined;
  if (capacityEnabled && !reserve) throw new PersonVmError('RUNTIME_NOT_READY');
  const {
    disk: configuration,
    native: nativeConfiguration,
    lifecycle,
  } = loaded.configuration;
  const industryVm = nativeConfiguration.accountLaunch?.industryVm;
  if (industryVm && !account)
    throw new ProductionHostConfigurationUnavailable();
  const {
    platform: platformLaunch,
    industry,
    resolve: resolveDevLaunchProfile,
  } = createProductionLaunchProfiles(
    nativeConfiguration.image,
    loaded.platform.memoryMiB,
    industryVm,
  );
  const imageCache = selectLaunchImageCache(
    platformLaunch,
    nativeConfiguration.publicImageCache && {
      ...platformLaunch,
      cache:
        deploymentProfile() === 'dev'
          ? nativeConfiguration.publicImageCache
          : { ...nativeConfiguration.publicImageCache, sourceOwner: 'root' },
    },
  );
  const { preprovision } = configuration;
  if (
    preprovision?.enabled &&
    !supportsPersonVmStoragePlatform(preprovision.platform)
  )
    throw new ProductionHostConfigurationUnavailable();
  const storage = createPersonVmStorageProvider(
    configuration,
    imageCache &&
      supportsPersonVmStoragePlatform(configuration.platform ?? 'macos')
      ? {
          image: platformLaunch.imageRef,
          imageCache,
          ...(account && {
            workTemplate: nativeConfiguration.accountLaunch?.workTemplate,
          }),
        }
      : undefined,
  );
  const industryLaunch =
    account && deploymentProfile() !== 'dev'
      ? createProductionIndustryLaunch({
          database: account.database,
          platform: platformLaunch,
          industry,
          configuration: loaded.configuration,
          maintenance: storage.maintenance,
        })
      : undefined;
  const resolveLaunchProfile: typeof resolveDevLaunchProfile =
    industryLaunch?.resolve ?? resolveDevLaunchProfile;
  assertProductionLaunchMemoryBudget(
    industryLaunch?.maximumMemoryMiB ??
      industry?.maximumMemoryMiB ??
      platformLaunch.memoryMiB,
    lifecycle.hostVmBudgetMiB,
  );
  const { runtime: disk, pool: poolPlatform } = storage;
  if (configuration.platform === 'linux-luks-xfs' && !imageCache)
    throw new ProductionHostConfigurationUnavailable();
  let diskPool: PersonVmDiskPoolOptions | undefined;
  if (preprovision?.enabled) {
    if (!poolPlatform) throw new ProductionHostConfigurationUnavailable();
    diskPool = Object.freeze({
      platform: poolPlatform,
      source: poolPlatform.source,
      minimumFreeBytes: BigInt(preprovision.minimumFreeBytes),
      reserveBytes: BigInt(preprovision.reserveBytes),
      targetReadyDisks:
        preprovision.targetReadyDisks ?? (account ? 1 : undefined),
      cleanupTimeoutMs: lifecycle.cleanupTimeoutMs,
    });
  }
  let launch: ConstructorParameters<typeof MicrosandboxPersonVm>[0]['launch'];
  if (account) {
    const { artifactRoot, probeSha256, imageProof, provisioner } =
      await verifyProductionAccountLaunch(
        disk,
        loaded.configuration,
        platformLaunch,
        signal,
      );
    const workDisk: PersonVmWorkDiskOwner = {
      disk,
      withCurrent: (binding, active, operation) =>
        withDEntryAccountWorkDisk(
          account.database,
          binding,
          false,
          active,
          operation,
        ),
      provisionFresh: (binding, mount, signal) =>
        withDEntryAccountWorkDisk(
          account.database,
          binding,
          true,
          signal,
          async (active, assertCurrent) =>
            provisioner.provision(
              binding,
              mount,
              active,
              assertCurrent,
              await poolPlatform?.readPreparedAccountWork(binding, active),
            ),
        ),
    };
    launch = {
      artifactRoot,
      probeSha256,
      industryArtifactRoot:
        nativeConfiguration.accountLaunch?.industryArtifactRoot,
      imageProof,
      profile: platformLaunch,
      ...((industry || industryLaunch) && {
        resolveProfile: resolveLaunchProfile,
      }),
      workDisk,
    };
  }
  const namespace = singleCompanyAccountGuest();
  const namespaceAgent = nativeConfiguration.namespaceAgentd;
  if (namespace !== Boolean(namespaceAgent))
    throw new ProductionHostConfigurationUnavailable();
  let namespaceRunner:
    ReturnType<typeof createNamespaceCommandRunner> | undefined;
  if (namespaceAgent) {
    const egress = loaded.configuration.egress;
    if (
      !account ||
      !imageCache ||
      !nativeConfiguration.readonlyDshRuntimeDisk ||
      nativeConfiguration.readonlyDshRuntimeDisk.provision !== 'disk' ||
      configuration.platform !== 'linux-luks-xfs' ||
      egress?.guestGatewayAddress !== '127.0.0.1'
    )
      throw new ProductionHostConfigurationUnavailable();
    await verifyNamespaceHost(signal);
    const { source } = await readPublicImageFlatRoot(
      imageCache,
      platformLaunch.imageRef,
      signal,
    );
    namespaceRunner = createNamespaceCommandRunner({
      rootImage: source,
      agent: namespaceAgent.binary,
      listenAddress: egress.listenAddress,
      startupTimeoutMs: loaded.configuration.web.startupTimeoutMs,
    });
  }
  const native = new MicrosandboxPersonVm({
    ...nativeConfiguration,
    ...(namespaceRunner && { runner: namespaceRunner, namespace: true }),
    ...(launch && { launch }),
    ...(account?.finalizedJournalHighWater && {
      finalizedJournalHighWater: account.finalizedJournalHighWater,
    }),
    image: platformLaunch.imageRef,
    publicImageCache: imageCache,
    memoryMiB: platformLaunch.memoryMiB,
    ...(capacityEnabled && {
      restartMemory: { memoryMiB: platformLaunch.memoryMiB, reserve },
    }),
    employeePortSlots: loaded.platform.employeePortSlots,
    seededPublicCache: poolPlatform?.hasSeededPublicCache.bind(poolPlatform),
    readPreparedPublicImageCache: poolPlatform
      ? account
        ? (binding, mount, active, verify) =>
            withDEntryAccountWorkDisk(
              account.database,
              binding,
              true,
              active,
              async (scoped, assertCurrent) => {
                const receipt = await poolPlatform.readPreparedPublicImageCache(
                  binding,
                  mount,
                  scoped,
                );
                await verify(receipt, scoped, assertCurrent);
              },
            )
        : async (binding, mount, active, verify) => {
            const receipt = await poolPlatform.readPreparedPublicImageCache(
              binding,
              mount,
              active,
            );
            await verify(receipt, active, async () => active.throwIfAborted());
          }
      : undefined,
    refreshBoundPublicCache:
      poolPlatform?.refreshBoundPublicCache.bind(poolPlatform),
  });
  signal.throwIfAborted();
  const egressInstallation = createProductionEgressInstallation(
    loaded,
    signal,
    (industry || industryLaunch) &&
      ((organizationId) => resolveLaunchProfile(organizationId).memoryMiB),
  );
  return Object.freeze({
    ...loaded,
    resolveLaunchProfile,
    industryLaunch,
    native,
    disk,
    diskPool,
    storage,
    egressInstallation,
    memoryGuestPlan: egressInstallation.memoryGuestPlan,
  });
}
