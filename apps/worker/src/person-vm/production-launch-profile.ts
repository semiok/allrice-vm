import { totalmem } from 'node:os';
import { PLATFORM_PERSON_VM_MEMORY_MAX_MIB } from '@allrice/contracts';
import {
  checkedPersonVmLaunchProfile,
  PERSON_VM_CAPACITY_OVERHEAD_MIB,
  PersonVmError,
  industryVolumeGuestMount,
  type PersonVmLaunchProfile,
  type PublicImageCache,
} from '@allrice/person-vm';
import {
  ProductionHostConfigurationUnavailable,
  type SealedIndustryVmPolicy,
} from './production-config.js';

export type PersonVmLaunchProfileResolver = (
  organizationId: string,
  industryId?: string,
) => PersonVmLaunchProfile;

export type SealedIndustryLaunchPolicy = Readonly<{
  resolve(organizationId: string): PersonVmLaunchProfile;
  maximumMemoryMiB: number;
  industryProfiles: readonly PersonVmLaunchProfile[];
}>;

type LaunchProfilePolicy = Readonly<{
  platform: PersonVmLaunchProfile;
  organizations?: ReadonlyMap<string, PersonVmLaunchProfile>;
  industries?: ReadonlyMap<string, PersonVmLaunchProfile>;
}>;

export function assertProductionLaunchMemoryBudget(
  maximumMemoryMiB: number,
  hostVmBudgetMiB?: number,
) {
  if (
    maximumMemoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB &&
    (hostVmBudgetMiB ?? 0) < maximumMemoryMiB + PERSON_VM_CAPACITY_OVERHEAD_MIB
  )
    throw new ProductionHostConfigurationUnavailable();
}

export function assertProductionHostMemoryCapacity(hostVmBudgetMiB?: number) {
  if (hostVmBudgetMiB !== undefined && hostVmBudgetMiB * 1024 ** 2 > totalmem())
    throw new PersonVmError('PROVIDER_FAILED');
}

export function createProductionLaunchProfiles(
  image: string,
  memoryMiB: number,
  industryVm?: SealedIndustryVmPolicy,
) {
  const platform = checkedPersonVmLaunchProfile({
    imageRef: image,
    imageDigest: image.slice(image.lastIndexOf('@') + 1),
    platform: 'linux/arm64',
    memoryMiB,
    readOnlyVolumes: [],
  });
  const industry =
    industryVm && sealedIndustryLaunchPolicy(platform, industryVm);
  return {
    platform,
    industry,
    resolve: industry?.resolve ?? createLaunchProfileResolver({ platform }),
  };
}

/** Only Host configuration populates the policy. An industry ID does not
 * authorize lookup of another organization's configuration or artifacts. */
export function createLaunchProfileResolver(policy: LaunchProfilePolicy) {
  const platform = checkedPersonVmLaunchProfile(policy.platform);
  const checked = (profiles?: LaunchProfilePolicy['organizations']) =>
    new Map(
      Array.from(
        profiles ?? [],
        ([id, profile]) => [id, checkedPersonVmLaunchProfile(profile)] as const,
      ),
    );
  const organizations = checked(policy.organizations);
  const industries = checked(policy.industries);
  return function resolveLaunchProfile(
    organizationId: string,
    industryId?: string,
  ) {
    return (
      organizations.get(organizationId) ??
      (industryId === undefined ? undefined : industries.get(industryId)) ??
      platform
    );
  };
}

/** A VM's organization is the only selection input at the account entry. */
export function sealedIndustryLaunchPolicy(
  platform: PersonVmLaunchProfile,
  policy: SealedIndustryVmPolicy,
): SealedIndustryLaunchPolicy {
  const industries = new Map(
    Object.entries(policy.industries).map(([id, industry]) => {
      const seen = new Set<string>();
      const readOnlyVolumes = industry.artifacts.map((artifactId) => {
        if (seen.has(artifactId))
          throw new ProductionHostConfigurationUnavailable();
        seen.add(artifactId);
        const artifact =
          Object.hasOwn(policy.artifacts, artifactId) &&
          policy.artifacts[artifactId];
        if (!artifact) throw new ProductionHostConfigurationUnavailable();
        return {
          ...artifact,
          artifactId,
          guestMount: industryVolumeGuestMount(artifact.role, artifactId),
          kind: 'disk' as const,
          format: 'raw' as const,
          fsType: 'ext4' as const,
          mode: 'ro' as const,
        };
      });
      return [
        id,
        checkedPersonVmLaunchProfile({
          ...platform,
          memoryMiB: industry.memoryMiB,
          readOnlyVolumes,
        }),
      ] as const;
    }),
  );
  const organizations = new Map(
    Object.entries(policy.organizations).map(([id, organization]) => {
      const selected = industries.get(organization.industryId);
      if (!selected) throw new ProductionHostConfigurationUnavailable();
      return [
        id.toLowerCase(),
        checkedPersonVmLaunchProfile({
          ...selected,
          memoryMiB: organization.memoryMiB ?? selected.memoryMiB,
        }),
      ] as const;
    }),
  );
  if (organizations.size !== Object.keys(policy.organizations).length)
    throw new ProductionHostConfigurationUnavailable();
  const resolve = createLaunchProfileResolver({ platform, organizations });
  return Object.freeze({
    resolve: (organizationId: string) => resolve(organizationId.toLowerCase()),
    industryProfiles: [...industries.values()],
    maximumMemoryMiB: Math.max(
      platform.memoryMiB,
      ...Array.from(organizations.values(), ({ memoryMiB }) => memoryMiB),
    ),
  });
}

export function selectLaunchImageCache(
  launch: PersonVmLaunchProfile,
  preprovisioned:
    | Readonly<
        Pick<PersonVmLaunchProfile, 'imageRef' | 'imageDigest' | 'platform'> & {
          cache: PublicImageCache;
        }
      >
    | undefined,
) {
  if (
    preprovisioned?.imageDigest === launch.imageDigest &&
    preprovisioned.platform === launch.platform &&
    preprovisioned.imageRef === launch.imageRef
  )
    return preprovisioned.cache;
}
