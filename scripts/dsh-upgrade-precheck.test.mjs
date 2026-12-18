import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runPrecheck } from './dsh-upgrade-precheck.mjs';

const root = resolve(import.meta.dirname, '..');
const repoLocal = join(root, '.local');
const rc3 = '0.3.0-rc.3';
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
  patch = await readFile(
    join(root, 'packages/dsh-web-composition/cordis.patch.yml'),
    'utf8',
  );
  patch += await readFile(
    join(root, 'packages/dsh-web-composition/cordis.upgrade-deny.patch.yml'),
    'utf8',
  );
  const profileInventory = baseline['plugin-profile-diff'].profiles.before;
  const contract = baseline['runtime-contract-diff'];
  const outbound = baseline['outbound-surface-diff'];
  snapshot = {
    schemaVersion: 1,
    version: rc3,
    packages: [
      {
        name: '@deepseek-ai/dsh-base',
        version: rc3,
        dependencies: { '@deepseek-ai/dsh-cua': rc3 },
      },
      { name: '@deepseek-ai/dsh-cua', version: rc3 },
    ],
    profiles: Object.fromEntries(
      Object.entries(profileInventory).map(([key, profile]) => [
        key,
        {
          evidence: 'isolated-runtime',
          plugins: Object.values(profile.plugins),
          capabilities: {
            tools: [],
            promptSha256: [],
            commands: [],
            shortcuts: [],
            rpc: [],
            mcpProviders: [],
            internalRequests: [],
          },
        },
      ]),
    ),
    outbound: {
      coverage: Object.fromEntries(
        Object.keys(profileInventory).map((key) => [
          key,
          outbound.coverageRequired,
        ]),
      ),
      observations: [],
    },
    runtime: {
      endpoints: contract.endpoints.before,
      privateInterfaces: [],
      artifacts: Object.fromEntries(
        Object.keys(contract.artifacts.before).map((key) => [
          key,
          {
            version: rc3,
            sha256: sha,
            ...(['guest', 'person-vm'].includes(key)
              ? { nodeVersion: '22.23.2' }
              : {}),
          },
        ]),
      ),
      ledger: contract.patchLedger.before.map((item) => ({
        ...item,
        upstreamVersion: rc3,
      })),
      compatibility: {
        ...contract.compatibility.before,
        sessionFormat: `dsh-session-jsonl-v4@${rc3}`,
      },
      assets: contract.privateAssets.before,
    },
  };
}, 30_000);

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

async function useSnapshot(edit, file) {
  const input = JSON.parse(JSON.stringify(snapshot));
  edit(input);
  const path = fixture(file);
  await writeJson(path, input);
  return runPrecheck({ candidate: path });
}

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
}, 30_000);

it('reports upstream CUA defaults when the managed profiles suppress both the UI and runtime group', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.profiles['upstream-default'].plugins.push(
      { id: 'ui-cua', package: '@deepseek-ai/dsh-cua', state: 'enabled' },
      {
        id: 'cua-runtime',
        package: '@deepseek-ai/dsh-cua/runtime-group',
        state: 'enabled',
      },
    );
  }, 'closed.json');
  expect(reports['plugin-profile-diff'].upstreamDefaults).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'ui-cua' })]),
  );
  expect(reports['plugin-profile-diff'].findings).toEqual([]);
  expect(Object.values(reports).flatMap(({ findings }) => findings)).toEqual(
    [],
  );
  expect(
    reports['distribution-diff'].packages.changed['@deepseek-ai/dsh-base']
      .after[0].dependencies,
  ).toEqual({ '@deepseek-ai/dsh-cua': rc3 });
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
        id: 'device-hub',
        package: '@deepseek-ai/dsh-device-hub',
        state: 'enabled',
      },
      {
        id: 'renamed-feedback',
        package: '@deepseek-ai/dsh-message-feedback',
        state: 'enabled',
      },
    );
    candidate.profiles['web-client'].capabilities.rpc.push(
      'cua/list',
      'sessionLog/upload',
    );
    candidate.profiles['ordinary-employee'].capabilities.tools.push({
      name: 'cua_run_code',
      schemaSha256: sha,
    });
  }, 'open.json');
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
  await Promise.all([
    mkdir(base, { recursive: true }),
    mkdir(web, { recursive: true }),
  ]);
  await writeJson(join(base, 'package.json'), {
    name: '@deepseek-ai/dsh-base',
    version: rc3,
  });
  await writeJson(join(web, 'package.json'), {
    name: '@deepseek-ai/dsh-web-app',
    version: rc3,
    main: './boom.js',
    dsh: { bundle: { patch: ['./cordis.patch.yml', './cua.patch.yml'] } },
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
    - id: shadow-audio
      name: '@deepseek-ai/dsh-text-to-speech-deepseek'
      disabled: !!js "false"
`,
  );
  await writeFile(
    join(web, 'cua.patch.yml'),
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
    patch + '\n- id: ui-plugin-manager\n  disabled: false\n',
  );
  const out = fixture('partial');
  const result = cli('--candidate', dir, '--out', out);
  expect(result.status, result.stderr).toBe(1);
  expect(await readdir(out)).toHaveLength(4);
  const report = JSON.parse(
    await readFile(join(out, 'plugin-profile-diff.json'), 'utf8'),
  );
  expect(
    report.profiles.after['upstream-default'].plugins[
      'cua-runtime/native-screen'
    ].state,
  ).toBe('enabled');
  expect(
    report.candidateComposition.guest.plugins['cua-runtime/native-screen']
      .state,
  ).toBe('disabled');
  expect(report.findings).toEqual(
    expect.arrayContaining([
      { code: 'required-plugin-disable-missing', id: 'ui-plugin-manager' },
      expect.objectContaining({
        code: 'legacy-plugin-reopened',
        id: 'ui-plugin-manager',
      }),
      expect.objectContaining({
        code: 'unauthorized-plugin',
        id: 'shadow-audio',
      }),
      expect.objectContaining({
        code: 'missing-effective-profile-evidence',
        profile: 'guest',
      }),
    ]),
  );
});

it('rejects mixed DSH versions, unowned private interfaces, inconsistent assets and artifact pins', async () => {
  const reports = await useSnapshot((candidate) => {
    candidate.packages[1].version = '0.2.1-rc.2';
    candidate.runtime.assets[Object.keys(candidate.runtime.assets)[0]].sha256 =
      'f'.repeat(64);
    candidate.runtime.artifacts.guest.nodeVersion = '22.23.4';
    candidate.runtime.privateInterfaces.push({
      upstreamInterface: '@deepseek-ai/dsh-subagent/internal',
      adapter: 'apps/worker/dsh/adapter.mjs',
      upstreamVersion: rc3,
      ledgerId: 'missing',
    });
    candidate.runtime.endpoints.push(
      '@deepseek-ai/dsh-web-app\tcomputer/use\tcomputer\tunary',
    );
  }, 'mixed.json');
  expect(reports['distribution-diff'].findings).toEqual([
    { code: 'candidate-single-generation-required' },
  ]);
  const runtime = reports['runtime-contract-diff'];
  expect(runtime.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'private-asset-mismatch' }),
      expect.objectContaining({
        code: 'artifact-pin-mismatch',
        artifact: 'guest',
      }),
      expect.objectContaining({ code: 'unowned-private-subpath' }),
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
      state: 'enabled',
      fields: ['deviceId', 'fileName'],
      conditions: ['onStart'],
      destinations: [
        'https://example-user:example-password@telemetry.example/private-tenant?token=example-token',
      ],
    });
    delete candidate.outbound.coverage.worker;
  }, 'outbound.json');
  const report = reports['outbound-surface-diff'];
  expect(report.status).toBe('blocked');
  expect(report.findings).toEqual(
    expect.arrayContaining([
      { code: 'missing-outbound-evidence', profile: 'worker' },
      {
        code: 'unapproved-outbound-surface',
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
