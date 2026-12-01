import { expect, it } from 'vitest';
import {
  INDUSTRY_VM_MEMORY_MIB,
  type PersonVmLaunchProfile,
} from '@allrice/person-vm';
import {
  createLaunchProfileResolver,
  sealedIndustryLaunchPolicy,
  selectLaunchImageCache,
} from './production-launch-profile.js';

function profile(tag: string, memoryMiB: number): PersonVmLaunchProfile {
  const imageDigest = 'sha256:' + tag.repeat(64);
  return {
    imageRef: 'docker.io/library/node@' + imageDigest,
    imageDigest,
    memoryMiB,
    platform: 'linux/arm64',
    readOnlyVolumes: [],
  };
}

it('uses sealed assignments before exposing an industry volume or memory tier', () => {
  const platform = profile('1', 2048);
  const configuration = {
    artifacts: {
      runtime: { role: 'env' as const, digest: 'a'.repeat(64) },
      references: { role: 'data' as const, digest: 'b'.repeat(64) },
    },
    industries: {
      science: { memoryMiB: 8192, artifacts: ['runtime', 'references'] },
    },
    organizations: {
      approved: { industryId: 'science' },
      expanded: { industryId: 'science', memoryMiB: 16384 },
    },
  };
  const policy = sealedIndustryLaunchPolicy(platform, configuration);
  expect(policy.maximumMemoryMiB).toBe(16384);
  expect(policy.resolve('unlisted')).toEqual(platform);
  expect(policy.resolve('approved')).toMatchObject({
    memoryMiB: 8192,
    readOnlyVolumes: [
      { guestMount: '/opt/refdata/references', role: 'data' },
      { guestMount: '/opt/science/runtime', role: 'env' },
    ],
  });
  expect(policy.resolve('EXPANDED').memoryMiB).toBe(16384);
  expect(() =>
    sealedIndustryLaunchPolicy(platform, { ...configuration, artifacts: {} }),
  ).toThrow('PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE');
  expect(() =>
    sealedIndustryLaunchPolicy(platform, {
      ...configuration,
      organizations: { spoof: { industryId: 'unlisted' } },
    }),
  ).toThrow('PERSON_VM_HOST_CONFIGURATION_UNAVAILABLE');
});

it('uses explicit organization, industry or stage A platform policy in that order', () => {
  const platform = profile('1', 2048);
  const research = profile('2', INDUSTRY_VM_MEMORY_MIB);
  const organization = profile('3', 3072);
  const organizations = new Map([['special', organization]]);
  const industries = new Map([['research', research]]);
  const resolveLaunchProfile = createLaunchProfileResolver({
    platform,
    organizations,
    industries,
  });
  organizations.clear();
  industries.clear();

  expect(resolveLaunchProfile('special', 'research')).toEqual(organization);
  expect(resolveLaunchProfile('common', 'research')).toEqual(research);
  expect(resolveLaunchProfile('common', 'research').memoryMiB).toBe(4096);
  expect(resolveLaunchProfile('common', 'unknown')).toEqual(platform);
  expect(resolveLaunchProfile('common')).toEqual(platform);
  expect(Object.isFrozen(resolveLaunchProfile('common').readOnlyVolumes)).toBe(
    true,
  );
});

it('reuses a preprovisioned release only for the same manifest and OCI reference', () => {
  const platform = profile('1', 2048);
  const cache = { directory: '/published/oci', manifestSha256: 'f'.repeat(64) };
  const seeded = { ...platform, cache };
  expect(selectLaunchImageCache(profile('1', 4096), seeded)).toBe(cache);
  expect(selectLaunchImageCache(profile('2', 2048), seeded)).toBeUndefined();
  expect(
    selectLaunchImageCache(
      {
        ...platform,
        imageRef: 'registry.invalid/node@' + platform.imageDigest,
      },
      seeded,
    ),
  ).toBeUndefined();
});
