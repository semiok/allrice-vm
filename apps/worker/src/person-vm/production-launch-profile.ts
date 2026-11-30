import {
  checkedPersonVmLaunchProfile,
  type PersonVmLaunchProfile,
  type PublicImageCache,
} from '@allrice/person-vm';

type LaunchProfilePolicy = Readonly<{
  platform: PersonVmLaunchProfile;
  organizations?: ReadonlyMap<string, PersonVmLaunchProfile>;
  industries?: ReadonlyMap<string, PersonVmLaunchProfile>;
}>;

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
