// Generated from apps/worker/dsh/distribution.json; run pnpm dsh:generate.

export const DSH_INSTALLED_DISTRIBUTION = {
  generation: 'dsh-0.2.1-rc.2-687f282',
  version: '0.2.1-rc.2',
  commit: '687f282e8625c6b8d11ff58211a90524be2e4317',
  sourceArchiveSha256:
    '157903b22c2881d3678d846755afe957a48df834e747deda805a1195ce25a146',
  profile: 'allrice-restricted.cordis.yml',
  frozenProfileAllowed: true,
} as const;

export const DSH_UPGRADE_CANDIDATE = DSH_INSTALLED_DISTRIBUTION;

export const DSH_FROZEN_PROFILE_GENERATIONS = [
  DSH_INSTALLED_DISTRIBUTION.generation,
] as const;
