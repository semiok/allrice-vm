// Generated from apps/worker/dsh/distribution.json; run pnpm dsh:generate.

export const DSH_INSTALLED_DISTRIBUTION = {
  generation: 'dsh-0.3.0-rc.4-22a53e1',
  version: '0.3.0-rc.4',
  commit: '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
  sourceArchiveSha256:
    '98406bd300c209064af3494480edc37e9d8d8804592b663e62b1d8e710a99c1d',
  profile: 'allrice-restricted.cordis.yml',
  frozenProfileAllowed: true,
  cordisVersion: '4.2.1',
  cliEntrypointSha256:
    'd35e3bd512c438ff509e4b0d0a39fc63d07076d340ea9d6a2a848c3a7c7e74ce',
  webFrontend: {
    script: 'assets/index-DhwETCdw.js',
    styles: ['assets/index-B-Ft6Qw2.css'],
  },
  nativeSessionCompatibility: [
    {
      birthGeneration: 'dsh-0.2.1-rc.2-687f282',
      runtimeGeneration: 'dsh-0.3.0-rc.4-22a53e1',
      profileId: 'account',
      birthJournalContract: 1,
      journalContract: 2,
      replayEvidence:
        'sha256:d3fb08aaabbd6e2289ba9c0c55e22e8d5b18e6b141b25ff9df0a58ad962c6092',
    },
    {
      birthGeneration: 'dsh-0.2.1-rc.2-687f282',
      runtimeGeneration: 'dsh-0.3.0-rc.4-22a53e1',
      profileId: 'restricted',
      birthJournalContract: 1,
      journalContract: 2,
      replayEvidence:
        'sha256:289502b7adaf7ce2f9c5efcc1538709b3b4482055cf430df04a500ac9fcce9e9',
    },
  ],
} as const;

export const DSH_UPGRADE_CANDIDATE = DSH_INSTALLED_DISTRIBUTION;
