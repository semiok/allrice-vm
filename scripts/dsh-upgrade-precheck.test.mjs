import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { parse, parseDocument, stringify } from 'yaml';
import {
  summarizeU4ModelTraffic,
  u4ProbePrompt,
  verifyU4CaptureBinding,
  verifyU4CaptureResult,
  verifyU4ModelRequestCorrelation,
  verifyU4ModelTraffic,
  verifyU4NativeProbe,
} from './dsh-upgrade-release-evidence.mjs';
import {
  personVmArtifactVersions,
  principalBuildVersion,
  runPrecheck,
  verifiedReferenceRetirement,
} from './dsh-upgrade-precheck.mjs';

const root = resolve(import.meta.dirname, '..');
vi.setConfig({ testTimeout: 30_000 });
const repoLocal = join(root, '.local');
const candidateVersion = '0.3.0-rc.5';
const sha = 'a'.repeat(64);
const script = join(root, 'scripts/dsh-upgrade-precheck.mjs');
const names = [
  'distribution-diff',
  'plugin-profile-diff',
  'outbound-surface-diff',
  'runtime-contract-diff',
];

let tmp;
let baseline;
let snapshot;
let patch;

const fixture = (name) => join(tmp, name);
const writeJson = (path, value) => writeFile(path, JSON.stringify(value));
const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');
const copy = (value) => JSON.parse(JSON.stringify(value));
const composition = 'packages/dsh-web-composition';
const webBundle = '@deepseek-ai/dsh-web-app';
const officialBundles = '@deepseek-ai/dsh-official-bundles';
const candidateDisables = {
  'ui-cua': '@deepseek-ai/dsh-cua',
  'cua-runtime': '@deepseek-ai/dsh-cua/runtime-group',
  'device-hub': '@deepseek-ai/dsh-device-hub',
  'ui-device-info': '@deepseek-ai/dsh-client-ui-device-info',
  'remote-connection': '@deepseek-ai/dsh-client-remote-connection',
  'shared-texture': '@deepseek-ai/dsh-shared-texture',
  'mcp-manager': '@deepseek-ai/dsh-mcp-manager',
};
const webProfiles = ['guest', 'ordinary-employee', 'web-client', 'person-vm'];
const forbiddenCuaTools = [
  'CUAClick',
  'computer_click',
  'computer_screenshot',
  'computer_type',
];
// Assert the policy independently of both the precheck's list and the YAML.
const requiredUpgradeIds = [
  'ui-cua',
  'cua-runtime',
  'device-hub',
  'ui-device-info',
  'remote-connection',
  'shared-texture',
  'mcp-manager',
  'tool-agent-team',
  'ui-agent-team',
  'tool-plugin-manager',
  'action-cards',
  'client-ui-action-cards',
  'creation-recommendations',
  'client-ui-creation-recommendations',
  'plugin-recommendations',
  'client-ui-plugin-recommendations',
  'entry-customization',
  'plugin-package-inventory-deepseek',
  'upstream-skills',
  'skill-office',
  'ui-account-notifications',
];

const bundleDigests = (patches) =>
  Object.fromEntries(
    Object.entries(patches).map(([key, bytes]) => [key, checksum(bytes)]),
  );

function bindPatch(candidate, text) {
  candidate.cordisPatch = text;
  candidate.cordisPatchSha256 = checksum(text);
}

function cli(...args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

beforeAll(async () => {
  await mkdir(repoLocal, { recursive: true });
  tmp = await mkdtemp(join(repoLocal, 'dsh-precheck-test-'));
  baseline = await runPrecheck();
  patch = await readFile(join(root, composition, 'cordis.patch.yml'), 'utf8');
  const profileInventory = baseline['plugin-profile-diff'].profiles.before;
  const contract = baseline['runtime-contract-diff'];
  const outbound = baseline['outbound-surface-diff'];
  const accountProfiles = ['ordinary-employee', 'guest', 'person-vm'];
  const modelProfiles = [
    'worker',
    'ordinary-employee',
    'technical-employee',
    'allrice-restricted',
  ];
  const nonWeb = ['worker', 'technical-employee', 'allrice-restricted'];
  const profiles = Object.fromEntries(
    Object.entries(profileInventory).map(([key, profile]) => [
      key,
      {
        evidence: 'isolated-runtime',
        contextSha256: sha,
        ...(accountProfiles.includes(key) && { accountGoalEnabled: false }),
        plugins: Object.values(profile.plugins).map((row) => ({
          ...row,
          state: row.state === 'conditional' ? 'disabled' : row.state,
        })),
        emptyCapabilities: ['shortcuts', 'mcpProviders', 'internalRequests'],
        capabilities: {
          tools: [{ name: 'ask_user', schemaSha256: sha }],
          promptSha256: [sha],
          commands: ['file', 'model'],
          shortcuts: [],
          rpc: nonWeb.includes(key)
            ? ['session/status']
            : ['session/list', 'commands/list'],
          mcpProviders: [],
          internalRequests: [],
        },
      },
    ]),
  );
  const observed = {
    coverage: Object.fromEntries(
      Object.keys(profileInventory).map((key) => [
        key,
        Object.fromEntries(
          outbound.coverageRequired.map((surface) => [
            surface,
            surface === 'model-requests' && modelProfiles.includes(key)
              ? 'observed'
              : 'none',
          ]),
        ),
      ]),
    ),
    observations: modelProfiles.map((profile) => ({
      profile,
      id: 'llm-deepseek',
      surface: 'model-requests',
      purpose: 'authorized-model-turn',
      state: 'enabled',
      fields: ['messages'],
      destinations: ['env:DEEPSEEK_BASE_URL'],
      conditions: ['authorizedTurn'],
    })),
  };
  const { installed, bundlePatches: installedBundles } =
    baseline['distribution-diff'];
  const native = createRequire(
    createRequire(join(root, composition, 'package.json')).resolve(
      '@deepseek-ai/dsh/package.json',
    ),
  );
  const packages = [];
  const bundlePatches = {};
  for (const name of installedBundles.installedWebTemplateBundles) {
    const manifest = native.resolve(name + '/package.json');
    const paths = [native(manifest).dsh.bundle.patch].flat();
    packages.push({
      name,
      version: candidateVersion,
      dsh: { bundle: { patch: paths } },
    });
    for (const path of paths)
      bundlePatches[name + '/' + path.slice(2)] = await readFile(
        join(dirname(manifest), path),
        'utf8',
      );
  }
  packages[0].dependencies = { '@deepseek-ai/dsh-cua': candidateVersion };
  packages.push({ name: '@deepseek-ai/dsh-cua', version: candidateVersion });
  packages.push({
    name: officialBundles,
    version: candidateVersion,
    main: './lib/index.js',
  });
  const referenceProfiles = copy(profiles);
  snapshot = {
    schemaVersion: 1,
    version: candidateVersion,
    packages,
    webTemplateBundles: installedBundles.installedWebTemplateBundles,
    bundlePatches,
    bundlePatchSha256: bundleDigests(bundlePatches),
    profiles,
    outbound: observed,
    reference: {
      schemaVersion: 1,
      version: installed.version,
      distributionCommit: installed.commit,
      cordisPatchSha256: checksum(patch),
      webTemplateBundles: installedBundles.installedWebTemplateBundles,
      bundlePatchSha256: installedBundles.installed,
      profiles: referenceProfiles,
      outbound: copy(observed),
    },
    runtime: {
      endpoints: contract.endpoints.before,
      privateInterfaces: [],
      artifacts: Object.fromEntries(
        Object.keys(contract.artifacts.before).map((key) => [
          key,
          {
            version: candidateVersion,
            sha256: sha,
            ...(['guest', 'person-vm'].includes(key)
              ? { nodeVersion: contract.artifacts.before.guest.nodeVersion }
              : {}),
          },
        ]),
      ),
      ledger: contract.patchLedger.before.map((item) => ({
        ...item,
        upstreamVersion: candidateVersion,
      })),
      compatibility: {
        ...contract.compatibility.before,
        sessionFormat: `dsh-session-jsonl-v4@${candidateVersion}`,
      },
      assets: contract.privateAssets.before,
    },
  };
  bindPatch(snapshot, patch);
}, 30_000);

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

async function useSnapshot(edit, file) {
  const input = copy(snapshot);
  edit(input);
  const path = fixture(file);
  await writeJson(path, input);
  return runPrecheck({ candidate: path });
}

it('requires the canonical contracts binding for a dynamic Principal version', () => {
  const binding =
    "import { DSH_INSTALLED_DISTRIBUTION } from '@allrice/contracts';";
  const declaration = 'const dshVersion = DSH_INSTALLED_DISTRIBUTION.version;';
  expect(principalBuildVersion(binding + declaration, candidateVersion)).toBe(
    candidateVersion,
  );
  expect(
    principalBuildVersion("const dshVersion = '0.2.1-rc.2';", candidateVersion),
  ).toBe('0.2.1-rc.2');
  expect(
    principalBuildVersion(
      binding.replace('@allrice/contracts', './local.js') + declaration,
      candidateVersion,
    ),
  ).toBeUndefined();
  expect(
    principalBuildVersion(`/* ${binding} */` + declaration, candidateVersion),
  ).toBeUndefined();
});

it('requires both Person VM checks to bind their default to the installed distribution', () => {
  const source = `
    import { DSH_INSTALLED_DISTRIBUTION } from '@allrice/contracts';
    export function createReadonlyDshDiskVerifier(version = DSH_INSTALLED_DISTRIBUTION.version) {
      return function verify(source) { if (source.dshVersion !== version) throw Error(); };
    }
    export async function verifyReadonlyDshDirectory(descriptor, version = DSH_INSTALLED_DISTRIBUTION.version) {
      if (descriptor.dshVersion !== version) throw Error();
    }
  `;
  expect(personVmArtifactVersions(source, candidateVersion)).toEqual([
    candidateVersion,
    candidateVersion,
  ]);
  expect(
    personVmArtifactVersions(
      source.replace('@allrice/contracts', './local.js'),
      candidateVersion,
    ),
  ).toEqual([undefined, undefined]);
  expect(
    personVmArtifactVersions(
      source.replace(
        'descriptor.dshVersion !== version',
        'descriptor.dshVersion !== unrelated',
      ),
      candidateVersion,
    ),
  ).toEqual([candidateVersion, undefined]);
  expect(
    personVmArtifactVersions(
      source.replace(
        'source.dshVersion !== version',
        "source.dshVersion !== '0.2.1-rc.2'",
      ),
      candidateVersion,
    ),
  ).toEqual(['0.2.1-rc.2', candidateVersion]);
});

it('reports the pinned current installation with four deterministic JSON files', async () => {
  const first = fixture('current-a');
  const second = fixture('current-b');
  for (const out of [first, second]) {
    const result = cli('--out', out);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.match(/pass \(0 blocking, 0 review\)/g)).toHaveLength(
      4,
    );
    expect((await readdir(out)).sort()).toEqual(
      names.map((name) => name + '.json').sort(),
    );
  }
  for (const name of names)
    expect(await readFile(join(first, name + '.json'))).toEqual(
      await readFile(join(second, name + '.json')),
    );
  const runtime = baseline['runtime-contract-diff'];
  expect(runtime.endpoints.before.length).toBeGreaterThan(0);
  expect(runtime.privateAssets.nextTraces).toHaveLength(5);
  expect(Object.keys(runtime.privateAssets.before)).toEqual(
    runtime.privateAssets.nextTraces,
  );
  expect(
    Object.values(baseline['plugin-profile-diff'].requiredDisables).every(
      Boolean,
    ),
  ).toBe(true);
  const composed = baseline['plugin-profile-diff'].installedComposition;
  for (const id of ['ui-cordis', 'office-kit']) {
    expect(composed['web-client'].plugins[id].state).toBe('enabled');
    expect(composed.guest.plugins[id].state).toBe('disabled');
  }
  for (const profile of ['web-client', 'guest']) {
    expect(composed[profile].plugins['agent-team'].state).toBe('enabled');
    for (const id of ['tool-agent-team', 'ui-agent-team'])
      expect(composed[profile].plugins[id].state).toBe('disabled');
  }
  expect(composed.guest.plugins['authentication-token']).toMatchObject({
    package: '@deepseek-ai/dsh-host-authentication-token',
    state: 'enabled',
  });
  expect(composed.guest.plugins['remote-connection'].state).toBe('disabled');
  const require = createRequire(join(root, composition, 'package.json'));
  const patchFile = 'cordis.patch.yml';
  const removedOverlay = 'cordis.upgrade-deny.patch.yml';
  const manifest = require('./package.json');
  expect(manifest.files).toContain(patchFile);
  expect(manifest.files).not.toContain(removedOverlay);
  expect(Object.hasOwn(manifest.exports, './' + removedOverlay)).toBe(false);
  expect(require.resolve('@allrice/dsh-web-composition/' + patchFile)).toBe(
    join(root, composition, patchFile),
  );
  expect(baseline['plugin-profile-diff'].requiredUpgradeDisables).toEqual(
    Object.fromEntries(requiredUpgradeIds.map((id) => [id, true])),
  );
}, 30_000);

it('accepts a snapshot only when its actual merged patch disables candidate defaults', async () => {
  const closed = await useSnapshot(() => {}, 'closed.json');
  expect(closed['plugin-profile-diff'].upstreamDefaults).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'ui-cua' })]),
  );
  expect(Object.values(closed).flatMap(({ findings }) => findings)).toEqual([]);
  expect(closed['plugin-profile-diff'].candidatePatch).toEqual({
    sha256: checksum(patch),
    runtimeSha256: checksum(patch),
  });
  expect(
    closed['distribution-diff'].packages.changed['@deepseek-ai/dsh-base']
      .after[0].dependencies,
  ).toEqual({ '@deepseek-ai/dsh-cua': candidateVersion });
});

it('requires explicit candidate disables even when a platform resolves the runtime row to disabled', async () => {
  const linuxOnly = await useSnapshot((candidate) => {
    bindPatch(
      candidate,
      stringify(parse(patch).filter(({ id }) => !(id in candidateDisables))),
    );
  }, 'linux-runtime-no-deny-overlay.json');
  expect(linuxOnly['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      ...Object.keys(candidateDisables).map((id) => ({
        code: 'candidate-upgrade-disable-missing',
        id,
      })),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'ui-cua',
        source: 'configured',
      }),
    ]),
  );
});

it('rejects a candidate patch digest without the bytes of the applied patch', async () => {
  const absent = await useSnapshot((candidate) => {
    delete candidate.cordisPatch;
  }, 'digest-without-applied-patch.json');
  expect(absent['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      { code: 'missing-candidate-cordis-patch' },
      { code: 'candidate-cordis-patch-digest-mismatch' },
    ]),
  );
});

it('blocks enabled aliases, conditional cloud audio, remote pairing, and direct capability reopens', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.profiles.guest.plugins.push(
      {
        id: 'renamed-capture',
        package: '@deepseek-ai/dsh-computer-use',
        state: 'enabled',
      },
      {
        id: 'voice',
        package: '@deepseek-ai/dsh-speech-to-text-deepseek',
        state: 'conditional',
      },
      {
        id: 'frame-bridge',
        package: '@deepseek-ai/dsh-shared-texture',
        state: 'enabled',
      },
      {
        id: 'token-service',
        package: '@deepseek-ai/dsh-host-authentication-token',
        state: 'enabled',
      },
      {
        id: 'renamed-feedback',
        package: '@deepseek-ai/dsh-message-feedback',
        state: 'enabled',
      },
    );
    candidate.profiles.guest.plugins.find(
      ({ id }) => id === 'device-hub',
    ).state = 'enabled';
    candidate.profiles.guest.capabilities.commands.push(
      '/export',
      '/plan',
      '/compact',
      '/goal',
    );
    candidate.profiles.guest.capabilities.rpc.push('goals/create', 'goals/get');
    candidate.profiles.worker.capabilities.rpc.push('goals/delete');
    candidate.profiles['web-client'].capabilities.rpc.push(
      'cua/list',
      'sessionLog/upload',
      'sessionFeedback/record',
      'messageFeedback/put',
      'pluginManager/installBundle',
      'pluginManager/listPlugins',
      'goals/create',
      'goals/get',
      'speech/transcribe',
      'speech/configure',
    );
    candidate.profiles['ordinary-employee'].capabilities.tools.push({
      name: 'cua_run_code',
      schemaSha256: sha,
    });
  }, 'open.json');
  const blockedCalls = reports['plugin-profile-diff'].findings
    .filter(({ code }) => code === 'legacy-capability-reopened')
    .map(({ id }) => id);
  expect(blockedCalls).toEqual(
    expect.arrayContaining([
      'sessionFeedback/record',
      'messageFeedback/put',
      'pluginManager/installBundle',
    ]),
  );
  expect(blockedCalls).toContain('goals/create');
  expect(blockedCalls).not.toContain('goals/get');
  expect(blockedCalls).not.toContain('pluginManager/listPlugins');
  expect(reports['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      ...['export', 'plan', 'compact', 'goal'].map((id) =>
        expect.objectContaining({
          code: 'legacy-capability-reopened',
          source: 'candidate',
          profile: 'guest',
          kind: 'commands',
          id,
        }),
      ),
      ...['guest', 'web-client'].map((profile) =>
        expect.objectContaining({
          code: 'legacy-capability-reopened',
          source: 'candidate',
          profile,
          kind: 'rpc',
          id: 'goals/create',
        }),
      ),
      expect.objectContaining({
        code: 'legacy-capability-reopened',
        source: 'candidate',
        profile: 'worker',
        kind: 'rpc',
        id: 'goals/delete',
      }),
      ...['speech/transcribe', 'speech/configure'].map((id) =>
        expect.objectContaining({
          code: 'unauthorized-capability',
          source: 'candidate',
          profile: 'web-client',
          surface: 'cloud-audio',
          id,
        }),
      ),
    ]),
  );
  expect(reports['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'renamed-capture',
        surface: 'computer-use',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'voice',
        surface: 'cloud-audio',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'device-hub',
        surface: 'remote-pairing',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'frame-bridge',
        surface: 'computer-use',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'token-service',
        surface: 'remote-pairing',
      }),
      expect.objectContaining({
        code: 'legacy-plugin-reopened',
        id: 'renamed-feedback',
      }),
      expect.objectContaining({
        code: 'unauthorized-capability',
        id: 'cua/list',
      }),
      expect.objectContaining({
        code: 'unauthorized-capability',
        id: 'cua_run_code',
      }),
      expect.objectContaining({
        code: 'legacy-capability-reopened',
        id: 'sessionLog/upload',
      }),
    ]),
  );
});

it('uses native bundle order and group disabling on manifest directories without running candidate JS', async () => {
  const dir = fixture('packages');
  const base = join(dir, 'base');
  const web = join(dir, 'web');
  const boot = join(dir, 'boot');
  const desktop = join(dir, 'desktop');
  const desktopBundle = '@deepseek-ai/dsh-web-desktop-layer';
  await Promise.all([
    mkdir(base, { recursive: true }),
    mkdir(web, { recursive: true }),
    mkdir(boot, { recursive: true }),
    mkdir(desktop, { recursive: true }),
  ]);
  await writeJson(join(base, 'package.json'), {
    name: '@deepseek-ai/dsh-base',
    version: candidateVersion,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  });
  await writeFile(join(base, 'cordis.patch.yml'), '[]');
  await writeJson(join(web, 'package.json'), {
    name: '@deepseek-ai/dsh-web-app',
    version: candidateVersion,
    main: './boom.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  });
  await writeJson(join(boot, 'package.json'), {
    name: '@deepseek-ai/dsh-app-boot',
    version: candidateVersion,
    main: './boot.js',
  });
  await writeFile(
    join(boot, 'boot.js'),
    `
    throw Error("Candidate boot code was executed");
    const PROFILE_TEMPLATES = {
      web: { bundles: ['@deepseek-ai/dsh-base', '${webBundle}', '${desktopBundle}'] },
    };
  `,
  );
  await writeJson(join(desktop, 'package.json'), {
    name: desktopBundle,
    version: candidateVersion,
    dsh: { bundle: { patch: './cua.patch.yml' } },
  });
  await writeFile(
    join(web, 'boom.js'),
    'throw Error("Candidate code was executed");',
  );
  await writeFile(
    join(web, 'cordis.patch.yml'),
    `- insert:
    - id: ui-plugin-manager
      name: '@deepseek-ai/dsh-client-ui-plugin-manager'
    - id: preset-desktop
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        plugins:
          - id: shadow-cua
            name: '@deepseek-ai/dsh-computer-use'
    - id: shadow-audio
      name: '@deepseek-ai/dsh-text-to-speech-deepseek'
      disabled: !!js "false"
`,
  );
  await writeFile(
    join(desktop, 'cua.patch.yml'),
    `- insert:
    - id: ui-cua
      name: '@deepseek-ai/dsh-cua'
    - id: cua-runtime
      name: '@deepseek-ai/dsh-cua/runtime-group'
      group: true
      config:
        - id: native-screen
          name: '@deepseek-ai/dsh-cua-macos'
`,
  );
  await writeFile(
    join(dir, 'cordis.patch.yml'),
    stringify([
      ...parse(patch).filter(({ id }) =>
        ['ui-cua', 'cua-runtime'].includes(id),
      ),
      { id: 'ui-plugin-manager', disabled: false },
      {
        id: 'ui-plugin-manager',
        name: '@deepseek-ai/dsh-wrong-name',
        disabled: true,
      },
      { id: 'missing-target', disabled: true },
    ]),
  );
  const out = fixture('partial');
  const result = cli('--candidate', dir, '--out', out);
  expect(result.status, result.stderr).toBe(1);
  expect(await readdir(out)).toHaveLength(4);
  const report = JSON.parse(
    await readFile(join(out, 'plugin-profile-diff.json'), 'utf8'),
  );
  expect(
    report.candidateComposition['upstream-default'].plugins[
      'cua-runtime/native-screen'
    ].state,
  ).toBe('enabled');
  expect(
    report.candidateComposition.guest.plugins['cua-runtime/native-screen']
      .state,
  ).toBe('disabled');
  for (const profile of ['allrice-restricted', 'technical-employee', 'worker'])
    expect(report.candidateComposition[profile].evidence).toBe('cordis-config');
  expect(report.findings).toEqual(
    expect.arrayContaining([
      { code: 'required-plugin-disable-missing', id: 'ui-plugin-manager' },
      expect.objectContaining({
        code: 'cordis-compose-warning',
        message: expect.stringContaining(
          'name mismatch for "ui-plugin-manager"',
        ),
      }),
      expect.objectContaining({
        code: 'cordis-compose-warning',
        message: 'patch: entry "missing-target" not found',
      }),
      expect.objectContaining({
        code: 'legacy-plugin-reopened',
        id: 'ui-plugin-manager',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'shadow-audio',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'shadow-cua',
      }),
      expect.objectContaining({
        code: 'missing-effective-profile-evidence',
        profile: 'guest',
      }),
    ]),
  );
});

async function writeCandidateDirectory(dir, candidate) {
  const directories = new Map();
  for (const pkg of candidate.packages) {
    const folder = join(dir, pkg.name.split('/')[1]);
    directories.set(pkg.name, folder);
    await mkdir(folder, { recursive: true });
    await writeJson(join(folder, 'package.json'), pkg);
  }
  for (const [key, bytes] of Object.entries(candidate.bundlePatches)) {
    const [, owner, path] = /^(@[^/]+\/[^/]+)\/(.+)$/.exec(key);
    const file = join(directories.get(owner), path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const officialDir = directories.get(officialBundles);
  await mkdir(join(officialDir, 'lib'), { recursive: true });
  await writeFile(
    join(officialDir, 'lib/index.js'),
    `throw Error("Candidate template code was executed");
const PROFILE_TEMPLATES = { web: { bundles: ${JSON.stringify(candidate.webTemplateBundles)} } };`,
  );
  await writeFile(join(dir, 'cordis.patch.yml'), candidate.cordisPatch);
  await writeJson(join(dir, 'precheck-snapshot.json'), candidate);
}

it.each(
  requiredUpgradeIds.flatMap((id) => [
    { id, action: 'remove' },
    { id, action: 're-enable' },
  ]),
)(
  'blocks candidate Cordis patch changes that $action $id',
  async ({ id, action }) => {
    const candidate = copy(snapshot);
    const rows = parse(patch);
    const original = rows.find((row) => row.id === id);
    expect(original).toMatchObject({ disabled: true });
    const changed =
      action === 'remove'
        ? rows.filter((row) => row.id !== id)
        : [...rows, { id, disabled: false }];
    bindPatch(candidate, stringify(changed));
    const dir = fixture('deny-' + action + '-' + id);
    await writeCandidateDirectory(dir, candidate);
    const { 'plugin-profile-diff': report } = await runPrecheck({
      candidate: dir,
    });
    expect(report.status).toBe('blocked');
    expect(report.requiredUpgradeDisables[id]).toBe(false);
    expect(report.findings).toContainEqual({
      code: 'required-upgrade-disable-missing',
      id,
    });
  },
);

it.each(['root', 'group'])(
  'blocks a denied package under a new %s entry even when configuration and capture agree',
  async (placement) => {
    const candidate = copy(snapshot);
    const id = 'workspace-extension';
    const group = 'workspace-layer';
    const pkg = candidateDisables['mcp-manager'];
    const groupPackage = '@deepseek-ai/cordis-plugin-group';
    const plugin = { id, name: pkg };
    const grouped = placement === 'group';
    const path = grouped ? group + '/' + id : id;
    const insert = grouped
      ? { id: group, name: groupPackage, group: true, config: [plugin] }
      : plugin;
    bindPatch(candidate, stringify([...parse(patch), { insert: [insert] }]));
    for (const profile of webProfiles) {
      const { plugins } = candidate.profiles[profile];
      if (grouped)
        plugins.push({
          id: group,
          path: group,
          package: groupPackage,
          state: 'enabled',
        });
      plugins.push({ id, path, package: pkg, state: 'enabled' });
    }
    const dir = fixture('disabled-package-' + placement);
    await writeCandidateDirectory(dir, candidate);

    const { 'plugin-profile-diff': report } = await runPrecheck({
      candidate: dir,
    });
    expect(Object.values(report.requiredUpgradeDisables)).toEqual(
      Array(requiredUpgradeIds.length).fill(true),
    );
    expect(report.candidateComposition.guest.plugins[path].state).toBe(
      'enabled',
    );
    expect(report.findings).not.toContainEqual(
      expect.objectContaining({ code: 'profile-composition-mismatch', id }),
    );
    for (const source of ['configured', 'candidate'])
      expect(report.findings).toContainEqual({
        code: 'required-upgrade-plugin-active',
        profile: 'guest',
        source,
        id,
        package: pkg,
        path,
      });
    expect(report.status).toBe('blocked');
  },
);

it.each([
  ['missing', undefined, false],
  ['wrong', '@deepseek-ai/dsh-unrelated', false],
  ['native', '@deepseek-ai/dsh-shared-texture', true],
])(
  'checks the %s shared-texture package qualifier',
  async (variant, name, expected) => {
    const id = 'shared-texture';
    const report = (
      await useSnapshot(
        (candidate) => {
          const rows = parse(patch);
          const row = rows.find((entry) => entry.id === id);
          if (name === undefined) delete row.name;
          else row.name = name;
          bindPatch(candidate, stringify(rows));
        },
        'texture-qualifier-' + variant + '.json',
      )
    )['plugin-profile-diff'];
    expect(report.requiredUpgradeDisables[id]).toBe(expected);
    const missing = { code: 'required-upgrade-disable-missing', id };
    if (expected) expect(report.findings).not.toContainEqual(missing);
    else expect(report.findings).toContainEqual(missing);
  },
);

it('rejects the fenced CUA tools in actual candidate directory and JSON inputs', async () => {
  const candidate = copy(snapshot);
  const profile = 'ordinary-employee';
  candidate.profiles[profile].capabilities.tools.push(
    ...forbiddenCuaTools.map((name) => ({ name, schemaSha256: sha })),
  );
  const dir = fixture('forbidden-cua-tools');
  await writeCandidateDirectory(dir, candidate);
  for (const candidatePath of [dir, join(dir, 'precheck-snapshot.json')]) {
    const { 'plugin-profile-diff': report } = await runPrecheck({
      candidate: candidatePath,
    });
    for (const id of forbiddenCuaTools)
      expect(report.findings).toContainEqual({
        code: 'unauthorized-capability',
        profile,
        source: 'candidate',
        kind: 'tools',
        id,
        surface: 'computer-use',
      });
    expect(report.status).toBe('blocked');
  }
});

it('blocks an isolated profile with a final re-enable despite an intact Cordis patch', async () => {
  const id = 'ui-account-notifications';
  const report = (
    await useSnapshot((candidate) => {
      candidate.profiles.guest.plugins.find((row) => row.id === id).state =
        'enabled';
    }, 'active-disabled-row.json')
  )['plugin-profile-diff'];
  expect(report.requiredUpgradeDisables[id]).toBe(true);
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      code: 'profile-composition-mismatch',
      profile: 'guest',
      source: 'candidate',
      id,
      reason: 'disabled-entry-active',
    }),
  );
});

it('blocks a directory missing applied Cordis files even when the receipt contains copies', async () => {
  const dir = fixture('missing-candidate-files');
  const candidate = copy(snapshot);
  await writeCandidateDirectory(dir, candidate);
  await rm(join(dir, 'cordis.patch.yml'));
  await rm(join(dir, 'dsh-web-app/cua.patch.yml'));
  const reports = await runPrecheck({ candidate: dir });
  expect(reports['distribution-diff'].findings).toContainEqual({
    code: 'candidate-bundle-layer-missing',
    path: webBundle + '/cua.patch.yml',
  });
  expect(reports['plugin-profile-diff'].findings).toContainEqual({
    code: 'missing-candidate-cordis-patch',
  });
});

it('accepts retired UI ids and reconciles disk composition with isolated profiles', async () => {
  const candidate = copy(snapshot);
  const rc4 = '0.3.0-rc.4';
  candidate.version = rc4;
  for (const pkg of candidate.packages) pkg.version = rc4;
  candidate.packages[0].dependencies['@deepseek-ai/dsh-cua'] = rc4;
  for (const entry of Object.values(candidate.runtime.artifacts))
    entry.version = rc4;
  for (const entry of candidate.runtime.ledger) entry.upstreamVersion = rc4;
  candidate.runtime.compatibility.sessionFormat = `dsh-session-jsonl-v4@${rc4}`;

  const retired = ['ui-settings-agent-loop', 'ui-settings-subagent'];
  const key = webBundle + '/cordis.patch.yml';
  const nativePatch = parseDocument(candidate.bundlePatches[key]);
  for (const layer of nativePatch.contents.items) {
    const insert = layer.get('insert');
    if (insert)
      insert.items = insert.items.filter(
        (row) => !retired.includes(row.get('id')),
      );
  }
  candidate.bundlePatches[key] = nativePatch.toString();
  candidate.bundlePatchSha256 = bundleDigests(candidate.bundlePatches);
  bindPatch(
    candidate,
    stringify(parse(patch).filter(({ id }) => !retired.includes(id))),
  );
  for (const profile of Object.values(candidate.profiles))
    profile.plugins = profile.plugins.filter(({ id }) => !retired.includes(id));
  const dir = fixture('rc4-directory');
  await writeCandidateDirectory(dir, candidate);
  const accepted = await runPrecheck({ candidate: dir });
  expect(Object.values(accepted).flatMap(({ findings }) => findings)).toEqual(
    [],
  );
  const pluginReport = accepted['plugin-profile-diff'];
  for (const id of retired)
    expect(pluginReport.requiredDisables).not.toHaveProperty(id);
  expect(pluginReport.reviews).toEqual([]);

  candidate.cordisPatchSha256 = checksum(patch);
  candidate.profiles.guest.plugins = candidate.profiles.guest.plugins.filter(
    ({ id }) => id !== 'agent-loop',
  );
  const removed = pluginReport.candidateComposition.guest.plugins['agent-loop'];
  expect(removed?.state).toBe('enabled');
  candidate.reference.profiles.worker.plugins.push({
    id: 'unrecorded-adapter',
    package: '@deepseek-ai/dsh-unrecorded-adapter',
    state: 'enabled',
  });
  await writeJson(join(dir, 'precheck-snapshot.json'), candidate);
  const mismatch = await runPrecheck({ candidate: dir });
  expect(mismatch['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      { code: 'candidate-cordis-patch-digest-mismatch' },
      expect.objectContaining({
        code: 'profile-composition-mismatch',
        profile: 'guest',
        source: 'candidate',
        id: 'agent-loop',
        reason: 'missing-runtime-entry',
      }),
      expect.objectContaining({
        code: 'profile-composition-mismatch',
        profile: 'worker',
        source: 'reference',
        id: 'unrecorded-adapter',
        reason: 'unexpected-runtime-entry',
      }),
    ]),
  );
}, 15_000);

it('reports duplicate snapshot and Cordis ids as structured blocking findings', async () => {
  const input = copy(snapshot);
  const agent = input.profiles.guest.plugins.find(({ id }) => id === 'agent');
  input.profiles.guest.plugins.push({
    ...agent,
    package: '@deepseek-ai/dsh-shadow',
  });
  const key = webBundle + '/cua.patch.yml';
  input.bundlePatches[key] +=
    "- insert:\n    - id: agent-team\n      name: '@deepseek-ai/dsh-agent-team'\n";
  input.bundlePatchSha256 = bundleDigests(input.bundlePatches);
  const file = fixture('plugin-conflict.json');
  const out = fixture('plugin-conflict-reports');
  await writeJson(file, input);
  const result = cli('--candidate', file, '--out', out);
  expect(result.status, result.stderr).toBe(1);
  expect(await readdir(out)).toHaveLength(4);
  const report = JSON.parse(
    await readFile(join(out, 'plugin-profile-diff.json'), 'utf8'),
  );
  expect(report.findings).toEqual(
    expect.arrayContaining(
      [
        ['configured', 'agent-team'],
        ['candidate', 'agent'],
      ].map(([source, id]) =>
        expect.objectContaining({
          code: 'duplicate-plugin-id',
          source,
          profile: 'guest',
          plugins: [
            expect.objectContaining({ id }),
            expect.objectContaining({ id }),
          ],
        }),
      ),
    ),
  );
});

it('rejects mixed DSH versions, unowned private interfaces, inconsistent assets and artifact pins', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.packages[2].version = '0.2.1-rc.2';
    candidate.packages[1].engines = { node: '>=26' };
    candidate.packages[1].peerDependencies = {
      '@deepseek-ai/dsh-agent': '0.2.1-rc.2',
    };
    for (const section of [
      'dependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      candidate.packages[1][section] ??= {};
      candidate.packages[1][section]['legacy-session'] =
        'npm:@deepseek-ai/dsh-session@0.2.1-rc.2';
    }
    candidate.runtime.assets[Object.keys(candidate.runtime.assets)[0]].sha256 =
      'f'.repeat(64);
    candidate.runtime.artifacts.guest.nodeVersion = '22.23.4';
    candidate.runtime.compatibility.sessionFormat = `other-format@${candidateVersion}`;
    candidate.runtime.ledger.pop();
    candidate.runtime.privateInterfaces.push({
      upstreamInterface: '@deepseek-ai/dsh-subagent/internal',
      adapter: 'apps/worker/dsh/adapter.mjs',
      upstreamVersion: candidateVersion,
      ledgerId: 'missing',
    });
    candidate.runtime.endpoints.push(
      '@deepseek-ai/dsh-web-app\tcomputer/use\tcomputer\tunary',
    );
  }, 'mixed.json');
  expect(reports['distribution-diff'].findings).toEqual(
    expect.arrayContaining([
      { code: 'candidate-single-generation-required' },
      expect.objectContaining({ code: 'candidate-node-incompatible' }),
      expect.objectContaining({
        code: 'candidate-dependency-generation-mismatch',
      }),
      expect.objectContaining({ code: 'candidate-dependency-missing' }),
    ]),
  );
  expect(
    reports['distribution-diff'].findings
      .filter(({ code }) => code === 'candidate-dsh-dependency-alias')
      .map(({ section }) => section),
  ).toEqual(['dependencies', 'optionalDependencies', 'peerDependencies']);
  const runtime = reports['runtime-contract-diff'];
  expect(runtime.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'private-asset-mismatch' }),
      expect.objectContaining({
        code: 'artifact-pin-mismatch',
        artifact: 'guest',
      }),
      expect.objectContaining({ code: 'unowned-private-subpath' }),
      expect.objectContaining({ code: 'runtime-compatibility-mismatch' }),
      expect.objectContaining({ code: 'unverified-patch-ledger-retirement' }),
    ]),
  );
  expect(Object.keys(runtime.endpoints.added)).toHaveLength(1);
});

it('blocks newly observed telemetry destinations and emits no credentials, query or raw paths', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.outbound.observations.push({
      id: 'new-collector',
      profile: 'guest',
      surface: 'telemetry',
      purpose: 'product-diagnostics',
      state: 'enabled',
      fields: ['deviceId', 'fileName'],
      conditions: ['onStart'],
      destinations: [
        'https://example-user:example-password@telemetry.example/private-tenant?token=example-token',
      ],
    });
    candidate.outbound.coverage.guest.telemetry = 'observed';
    const model = candidate.outbound.observations.find(
      (item) => item.profile === 'worker',
    );
    model.fields.push('rawAttachment');
    model.conditions.push('onStart');
    const prior = candidate.reference.outbound.observations.find(
      ({ profile }) => profile === 'technical-employee',
    );
    prior.state = 'conditional';
    prior.conditions.push('userConsent');
    delete candidate.outbound.coverage.worker;
  }, 'outbound.json');
  const report = reports['outbound-surface-diff'];
  expect(report.status).toBe('blocked');
  expect(report.findings).toEqual(
    expect.arrayContaining([
      {
        code: 'missing-outbound-evidence',
        profile: 'worker',
        source: 'candidate',
      },
      {
        code: 'unapproved-outbound-surface',
        source: 'candidate',
        profile: 'worker',
        id: 'llm-deepseek',
        surface: 'model-requests',
      },
      {
        code: 'unapproved-outbound-surface',
        source: 'candidate',
        profile: 'technical-employee',
        id: 'llm-deepseek',
        surface: 'model-requests',
      },
      {
        code: 'unapproved-outbound-surface',
        source: 'candidate',
        profile: 'guest',
        id: 'new-collector',
        surface: 'telemetry',
      },
    ]),
  );
  const json = JSON.stringify(report);
  expect(json).toContain('https://telemetry.example#path-sha256=');
  for (const secret of [
    'example-user',
    'example-password',
    'private-tenant',
    'example-token',
  ])
    expect(json).not.toContain(secret);
});

it('blocks sensitive outbound receipts on both sides of a matching self-reported pair', async () => {
  const sensitive = ['feedback', 'log-upload', 'telemetry'];
  const reports = await useSnapshot((candidate) => {
    for (const proof of [candidate.reference.outbound, candidate.outbound]) {
      for (const surface of sensitive) {
        proof.coverage.guest[surface] = 'observed';
        proof.observations.push({
          profile: 'guest',
          id: 'collector',
          surface,
          purpose: 'diagnostics',
          state: 'enabled',
          fields: ['sessionId'],
          destinations: ['https://diagnostics.example'],
          conditions: ['onStart'],
        });
      }
    }
  }, 'matching-private-outbound.json');
  const report = reports['outbound-surface-diff'];
  expect(report.observed.changed).toEqual({});
  expect(report.findings).toEqual(
    ['reference', 'candidate'].flatMap((source) =>
      sensitive.map((surface) => ({
        code: 'unapproved-outbound-surface',
        source,
        profile: 'guest',
        id: 'collector',
        surface,
      })),
    ),
  );
});

it('blocks changes to telemetry activation even when both Linux receipts report no egress', async () => {
  const reports = await useSnapshot((candidate) => {
    bindPatch(
      candidate,
      stringify(
        parse(patch).filter(
          ({ id }) =>
            id !== 'desktop-product-telemetry' && id !== 'product-analytics',
        ),
      ),
    );
    const key = webBundle + '/cua.patch.yml';
    candidate.bundlePatches[key] += `
- id: desktop-product-telemetry
  disabled: !!js "process.platform !== 'darwin'"
- id: product-analytics
  inject: [desktopReady]
`;
    candidate.bundlePatchSha256 = bundleDigests(candidate.bundlePatches);
  }, 'changed-telemetry-conditions.json');
  const report = reports['outbound-surface-diff'];
  for (const id of ['desktop-product-telemetry', 'product-analytics']) {
    const key = 'web-client:' + id;
    const { before, after } = report.configured.changed[key];
    expect(before.state).toBe('disabled');
    expect(after.state).toBe('conditional');
    expect(after.conditionSha256).not.toBe(before.conditionSha256);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'changed-sensitive-outbound-config',
        id: key,
      }),
    );
  }
});

it('rejects model observations that conflict with the paired isolated plugin state', async () => {
  const reports = await useSnapshot((candidate) => {
    for (const profiles of [candidate.reference.profiles, candidate.profiles])
      profiles.worker.plugins.find(({ id }) => id === 'llm-deepseek').state =
        'disabled';
  }, 'contradictory-model-observations.json');
  expect(reports['outbound-surface-diff'].findings).toEqual(
    expect.arrayContaining(
      ['reference', 'candidate'].map((source) => ({
        code: 'outbound-profile-state-mismatch',
        source,
        profile: 'worker',
        id: 'llm-deepseek',
        surface: 'model-requests',
      })),
    ),
  );
});

it('requires the observed model provider to be present and active in the isolated profile', async () => {
  const reports = await useSnapshot((candidate) => {
    bindPatch(candidate, patch + '\n- id: llm-deepseek\n  disabled: true\n');
    for (const profile of webProfiles)
      candidate.profiles[profile].plugins = candidate.profiles[
        profile
      ].plugins.filter(({ id }) => id !== 'llm-deepseek');
  }, 'model-observation-without-provider.json');
  expect(reports['plugin-profile-diff'].findings).toEqual([]);
  expect(reports['outbound-surface-diff'].findings).toContainEqual({
    code: 'outbound-profile-state-mismatch',
    source: 'candidate',
    profile: 'ordinary-employee',
    id: 'llm-deepseek',
    surface: 'model-requests',
  });
});

it('requires matching captures, explicit disable and no observed outbound for an RC.2 retirement', () => {
  const name = 'web-client';
  const priorVersion = '0.2.1-rc.2';
  const input = copy(snapshot);
  input.version = '0.3.0-rc.4';
  const reference = input.reference.profiles[name];
  const actual = input.profiles[name];
  const id = 'plugin-package-inventory-deepseek';
  const retired = { kind: 'plugin', id, surface: 'plugin-inventory' };
  const installed = { id, package: '@deepseek-ai/dsh-' + id, state: 'enabled' };
  reference.plugins = reference.plugins.filter((row) => row.id !== id);
  reference.plugins.push(installed);
  actual.plugins = actual.plugins.filter((row) => row.id !== id);
  actual.plugins.push({ ...installed, state: 'disabled' });
  input.composed = copy(input.profiles);
  const verify = () =>
    verifiedReferenceRetirement(priorVersion, input, name, retired);

  expect(verify()).toBe(true);
  expect(verifiedReferenceRetirement(input.version, input, name, retired)).toBe(
    false,
  );
  actual.contextSha256 = 'b'.repeat(64);
  expect(verify()).toBe(false);
  actual.contextSha256 = reference.contextSha256;
  actual.plugins.at(-1).state = 'enabled';
  expect(verify()).toBe(false);
  actual.plugins.at(-1).state = 'disabled';
  input.reference.outbound.observations.push({
    profile: name,
    id: 'llm-deepseek',
    purpose: 'authorized-model-turn',
    state: 'enabled',
    surface: 'model-requests',
    fields: ['dsh_plugin_packages'],
    destinations: ['local'],
  });
  expect(verify()).toBe(false);
});

it('does not accept an installed self-comparison as U4 release evidence', async () => {
  const reports = await runPrecheck({
    releaseEvidence: fixture('receipt.json'),
  });
  expect(reports['distribution-diff'].findings).toContainEqual({
    code: 'release-evidence-mismatch',
    message: 'candidate workspace',
  });
});

it('binds the original runtime parts to one run and the exact source and installation', () => {
  const expected = {
    schemaVersion: 1,
    profile: 'ordinary-employee',
    source: { head: 'a'.repeat(40), tree: 'b'.repeat(40) },
    installation: { dshVersion: '0.3.0-rc.4', files: { runtimeEntry: sha } },
  };
  const capture = {
    ...expected,
    runId: 'aaaa0000-0000-4000-8000-000000000001',
  };
  expect(() =>
    verifyU4CaptureBinding(capture, expected, [capture, capture]),
  ).not.toThrow();
  const previous = {
    ...capture,
    source: { ...expected.source, head: 'c'.repeat(40) },
  };
  expect(() => verifyU4CaptureBinding(previous, expected, [previous])).toThrow(
    'current capture source and installation',
  );
  const unrelated = {
    ...capture,
    runId: 'aaaa0000-0000-4000-8000-000000000002',
  };
  expect(() =>
    verifyU4CaptureBinding(capture, expected, [capture, unrelated]),
  ).toThrow('all capture parts must come from one runtime');
});

it('rejects a complete set of Profile files from a failed or unsafe capture', () => {
  const inputs = { receipt: sha, network: sha, graph: sha };
  const completed = { exitCode: 0, inputs };
  const receipt = {
    cUaAndRecommendationTools: 0,
    recommendationAndCuaModules: [],
    activeCuaOrRecommendationPlugins: [],
    modelAcknowledged: true,
    nativeReply: true,
  };
  const graph = {
    capability: { knownClientModules: ['@deepseek-ai/dsh-llm'] },
  };
  const verify = (run = completed, raw = receipt, effective = graph) =>
    verifyU4CaptureResult(
      'ordinary-employee',
      'candidate',
      raw,
      effective,
      run,
      inputs,
    );
  expect(() => verify()).not.toThrow();
  expect(() => verify({ ...completed, exitCode: 1 })).toThrow(
    'Profile capture did not finish successfully',
  );
  expect(() =>
    verify({ ...completed, inputs: { ...inputs, graph: 'b'.repeat(64) } }),
  ).toThrow('completed Profile capture files');
  expect(() => verify(completed, { ...receipt, nativeReply: false })).toThrow(
    'native model reply was not delivered',
  );
  for (const module of [
    '@deepseek-ai/dsh-client-ui-plugin-recommendations',
    '@deepseek-ai/dsh-client-ui-device-info',
    '@deepseek-ai/dsh-client-remote-connection',
    '@deepseek-ai/dsh-shared-texture',
    '@deepseek-ai/dsh-client-ui-voice-input',
    '@deepseek-ai/dsh-client-ui-account-notifications',
    '@deepseek-ai/dsh-upstream-skills',
    '@deepseek-ai/dsh-skill-office',
  ]) {
    expect(() =>
      verify(completed, receipt, {
        capability: { knownClientModules: [module] },
      }),
    ).toThrow('forbidden module in effective client graph');
  }
  for (const capability of [
    ...[...forbiddenCuaTools, 'plugin_manager'].map((name) => ({
      tools: [{ name }],
    })),
    { commands: ['/remote-pair'] },
    { shortcuts: ['activateVoiceInput'] },
    { rpc: ['speech/transcribe'] },
    { visibleMcpServers: ['desktop_control'] },
    { internalRequests: ['sharedTexture/configure'] },
  ]) {
    expect(() =>
      verify(completed, receipt, {
        capability: { ...graph.capability, ...capability },
      }),
    ).toThrow('forbidden capability in effective Profile');
  }
  expect(() =>
    verify(completed, receipt, {
      capability: {
        knownClientModules: ['@deepseek-ai/dsh-host-authentication-token'],
        rpc: ['session/list'],
      },
    }),
  ).not.toThrow();
});

it('requires the matched native input, committed message, and completed turn', () => {
  const sessionId = 'met309-native-probe';
  const input = {
    type: 'user/message',
    seq: 2,
    data: {
      role: 'user',
      id: 'input',
      source: { kind: 'user' },
      content: [{ type: 'text', text: u4ProbePrompt(sessionId) }],
    },
  };
  const start = { type: 'turn/start', seq: 1, data: { turn: 1 } };
  const output = {
    type: 'assistant/message',
    seq: 3,
    data: {
      turn: 1,
      message: {
        role: 'assistant',
        id: 'reply',
        source: { kind: 'model' },
        content: [{ type: 'text', text: 'MET309_LOCAL_RECEIPT' }],
      },
    },
  };
  const end = {
    type: 'turn/end',
    seq: 4,
    data: { turn: 1, reason: { kind: 'completed' } },
  };
  expect(() =>
    verifyU4NativeProbe({ sessionId, events: [start, input, output, end] }),
  ).not.toThrow();
  expect(() =>
    verifyU4NativeProbe({
      sessionId,
      events: [
        start,
        input,
        { ...output, type: 'assistant/attempt' },
        {
          ...end,
          data: { ...end.data, reason: { kind: 'error' } },
        },
      ],
    }),
  ).toThrow('native probe did not commit its reply and completed turn');
});

it('matches repeated requests by observation group without leaving unmatched records', () => {
  const profile = 'worker';
  const assistant = {
    purpose: 'employee-turn',
    path: '/v1/messages',
    fields: ['messages', 'tools'],
    headers: ['x-api-key'],
  };
  const retry = { ...assistant, fields: [...assistant.fields, 'system'] };
  const title = { ...assistant, purpose: 'session-title' };
  const repeated = [assistant, retry, assistant];
  const oneObservation = summarizeU4ModelTraffic(profile, repeated);
  expect(oneObservation).toHaveLength(1);
  expect(() =>
    verifyU4ModelTraffic(profile, repeated, oneObservation),
  ).not.toThrow();
  expect(() =>
    verifyU4ModelTraffic(
      profile,
      repeated,
      summarizeU4ModelTraffic(profile, [assistant, title]),
    ),
  ).toThrow('release egress observations must match all receiver requests');
  expect(() =>
    verifyU4ModelTraffic(
      profile,
      repeated,
      summarizeU4ModelTraffic(profile, [assistant]),
    ),
  ).toThrow('release egress observations must match all receiver requests');
  expect(() =>
    summarizeU4ModelTraffic(profile, [
      assistant,
      { ...retry, fields: [...retry.fields, 'dsh_plugin_packages'] },
    ]),
  ).toThrow('observed plugin inventory egress');
});

it('uses each native invocation to distinguish requests that have the same HTTP fields', () => {
  const purposes = ['employee-turn', 'session-title', 'compaction'];
  const nativeCalls = purposes.map((purpose, index) => ({
    invocationId: 'call-' + index,
    purpose,
  }));
  const requests = nativeCalls.map((call, index) => ({
    ...call,
    requestId: 'request-' + index,
    method: 'POST',
    path: '/v1/messages',
    fields: ['messages'],
    headers: ['x-api-key'],
  }));
  const http = requests.map((row) => ({ ...row, origin: 'http://127.0.0.1' }));
  expect(() =>
    verifyU4ModelRequestCorrelation(requests, { http, nativeCalls }),
  ).not.toThrow();
  expect(
    summarizeU4ModelTraffic('worker', requests).map(({ purpose }) => purpose),
  ).toEqual(purposes);

  const [ordinary, ...rest] = requests;
  expect(() =>
    summarizeU4ModelTraffic('worker', [{ ...ordinary, purpose: undefined }]),
  ).toThrow('missing or unverified native model purpose');
  expect(() =>
    verifyU4ModelRequestCorrelation(
      [{ ...ordinary, purpose: 'session-title' }, ...rest],
      { http, nativeCalls },
    ),
  ).toThrow('original native invocation purpose');
  expect(() =>
    verifyU4ModelRequestCorrelation([ordinary, ordinary, ...rest], {
      http,
      nativeCalls,
    }),
  ).toThrow('unique HTTP request receipt');
});

it('blocks a plugin inventory field even when the outbound observation labels it as a model request', async () => {
  const reports = await useSnapshot((candidate) => {
    for (const { outbound } of [candidate.reference, candidate]) {
      const row = outbound.observations.find(
        (item) => item.profile === 'worker',
      );
      row.fields.push('dsh_plugin_packages');
    }
  }, 'unapproved-plugin-inventory-field.json');
  expect(reports['outbound-surface-diff'].findings).toEqual(
    ['reference', 'candidate'].map((source) => ({
      code: 'unapproved-outbound-surface',
      source,
      profile: 'worker',
      id: 'llm-deepseek',
      surface: 'model-requests',
    })),
  );
});

it('requires the old registry probe to be absent from the active candidate and disabled on disk', () => {
  const name = 'web-client';
  const input = copy(snapshot);
  input.version = '0.3.0-rc.4';
  input.composed = copy(input.profiles);
  const host = input.composed[name].plugins.find(
    ({ id }) => id === 'allrice-plugin-manager-host',
  );
  host.config = { registryProbeEnabled: false };
  const id = 'pluginRegistryProbe/fastest';
  input.reference.profiles[name].capabilities.rpc.push(id);
  const retirement = { kind: 'rpc', id, surface: 'plugin-installation' };
  const verify = () =>
    verifiedReferenceRetirement('0.2.1-rc.2', input, name, retirement);

  expect(verify()).toBe(true);
  host.config.registryProbeEnabled = true;
  expect(verify()).toBe(false);
  host.config.registryProbeEnabled = false;
  input.profiles[name].capabilities.rpc.push(id);
  expect(verify()).toBe(false);
});

it('blocks model-facing Goal tools on the ordinary Web profile while retaining history RPC', async () => {
  const tools = ['get_goal', 'create_goal', 'update_goal'];
  const reports = await useSnapshot((candidate) => {
    for (const profiles of [candidate.reference.profiles, candidate.profiles]) {
      const { capabilities } = profiles['web-client'];
      capabilities.tools.push(
        ...tools.map((name) => ({ name, schemaSha256: sha })),
      );
      capabilities.rpc.push('goals/get');
    }
  }, 'closed-web-goal-tools.json');
  const report = reports['plugin-profile-diff'];
  expect(report.findings).toEqual(
    ['reference', 'candidate'].flatMap((source) =>
      tools.map((id) => ({
        code: 'legacy-capability-reopened',
        profile: 'web-client',
        source,
        kind: 'tools',
        id,
        surface: undefined,
      })),
    ),
  );
});

it('accepts Goal capabilities in the same explicitly enabled account launch context', async () => {
  const same = await useSnapshot((candidate) => {
    for (const profile of [
      candidate.profiles.guest,
      candidate.reference.profiles.guest,
    ]) {
      profile.accountGoalEnabled = true;
      for (const plugin of profile.plugins)
        if (['command-goal', 'goal-round-driver'].includes(plugin.id))
          plugin.state = 'enabled';
      profile.capabilities.commands.push('goal');
      profile.capabilities.rpc.push('goals/create', 'goals/get');
    }
  }, 'account-goal.json');
  expect(same['plugin-profile-diff'].findings).toEqual([]);
});

it('requires the Goal driver and positive prompt evidence from isolation', async () => {
  const missingDriver = await useSnapshot((candidate) => {
    for (const profile of [
      candidate.profiles.guest,
      candidate.reference.profiles.guest,
    ]) {
      profile.accountGoalEnabled = true;
      for (const plugin of profile.plugins)
        if (['command-goal', 'goal-round-driver'].includes(plugin.id))
          plugin.state = 'enabled';
    }
    candidate.profiles.guest.plugins.find(
      ({ id, path }) => id === 'goal-round-driver' && id === path,
    ).state = 'disabled';
    for (const profile of [
      candidate.profiles.worker,
      candidate.reference.profiles.worker,
    ]) {
      profile.capabilities.promptSha256 = [];
      profile.emptyCapabilities.push('promptSha256');
    }
  }, 'missing-account-driver-and-prompt.json');
  expect(missingDriver['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      {
        code: 'account-goal-runtime-mismatch',
        profile: 'guest',
        source: 'candidate',
        id: 'goal-round-driver',
      },
      { code: 'missing-effective-profile-evidence', profile: 'worker' },
      { code: 'missing-reference-profile-evidence', profile: 'worker' },
    ]),
  );
});

it('rejects a changed Goal launch context and incomplete profile evidence', async () => {
  const broken = await useSnapshot((candidate) => {
    candidate.profiles.guest.accountGoalEnabled = true;
    candidate.profiles.guest.plugins.find(
      ({ id }) => id === 'command-goal',
    ).state = 'enabled';
    candidate.profiles.guest.capabilities.tools = [];
    candidate.profiles.guest.emptyCapabilities.push('tools');
    delete candidate.profiles['upstream-default'].capabilities;
    delete candidate.profiles['upstream-default'].emptyCapabilities;
    delete candidate.reference.profiles.worker;
  }, 'bad-capabilities.json');
  expect(broken['plugin-profile-diff'].findings).toEqual(
    expect.arrayContaining([
      { code: 'profile-launch-context-mismatch', profile: 'guest' },
      { code: 'missing-effective-profile-evidence', profile: 'guest' },
      {
        code: 'missing-effective-profile-evidence',
        profile: 'upstream-default',
      },
      { code: 'missing-reference-profile-evidence', profile: 'worker' },
      expect.objectContaining({
        code: 'legacy-plugin-reopened',
        id: 'command-goal',
      }),
    ]),
  );
});

it('keeps disk and isolated asset digests independently and accounts for added private assets', async () => {
  const dir = fixture('asset-evidence');
  const pkg = join(dir, 'document-preview');
  await mkdir(join(pkg, 'lib'), { recursive: true });
  const name = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview';
  await writeJson(join(pkg, 'package.json'), {
    name,
    version: candidateVersion,
  });
  const require = createRequire(join(root, 'apps/web/package.json'));
  const installed = dirname(require.resolve(name + '/package.json'));
  const bytes = await readFile(join(installed, 'lib/client.pdf.js'));
  const wanted = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(pkg, 'lib/client.pdf.js'), bytes);
  const copy = JSON.parse(JSON.stringify(snapshot));
  const key = name + '/lib/client.pdf.js';
  Object.assign(copy.runtime.assets[key], {
    expectedSha256: wanted,
    sha256: sha,
  });
  copy.runtime.assets[name + '/lib/client.extra.js'] = {
    package: name,
    path: 'lib/client.extra.js',
    sha256: sha,
    expectedSha256: sha,
    exports: [],
  };
  await writeJson(join(dir, 'precheck-snapshot.json'), copy);
  const { 'runtime-contract-diff': report } = await runPrecheck({
    candidate: dir,
  });
  expect(report.privateAssets.after[key]).toMatchObject({
    diskSha256: wanted,
    sha256: sha,
  });
  expect(report.findings).toEqual(
    expect.arrayContaining([
      { code: 'private-asset-mismatch', asset: key },
      { code: 'new-private-asset', asset: name + '/lib/client.extra.js' },
    ]),
  );
  delete copy.runtime.assets[key];
  await writeJson(join(dir, 'precheck-snapshot.json'), copy);
  const { 'runtime-contract-diff': omitted } = await runPrecheck({
    candidate: dir,
  });
  expect(omitted.privateAssets.after[key]).toMatchObject({
    diskSha256: wanted,
    sha256: null,
  });
  expect(omitted.findings).toContainEqual({
    code: 'private-asset-mismatch',
    asset: key,
  });
});

it('does not emit dependency credentials or accept file paths as observation labels', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.profiles.guest.plugins.push({
      id: 'local-host',
      path: 'preset/file:///Users/example/private-workspace/account-guest-control.js',
      package:
        'file:///Users/example/private-workspace/account-guest-control.js',
      state: 'enabled',
    });
    candidate.packages[1].dependencies = {
      example:
        'git+https://sample-user:sample-password@repo.example/secret-path?token=secret-token',
    };
  }, 'package-secrets.json');
  const result = JSON.stringify(reports);
  expect(result).toContain('redacted-sha256:');
  expect(result).toContain('local-path-sha256:');
  expect(result).not.toContain('private-workspace');
  for (const secret of [
    'sample-user',
    'sample-password',
    'secret-path',
    'secret-token',
  ])
    expect(result).not.toContain(secret);
  await expect(
    useSnapshot((candidate) => {
      candidate.outbound.observations[0].conditions.push(
        '/Users/example/private-file.pdf',
      );
    }, 'path-in-outbound.json'),
  ).rejects.toThrow('Invalid candidate snapshot outbound metadata');
  expect(cli('--candidate', '').status).toBe(2);
}, 30_000);
