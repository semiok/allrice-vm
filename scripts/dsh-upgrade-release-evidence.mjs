import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const digest = async (path) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};
const contextDigest = (context) =>
  createHash('sha256').update(JSON.stringify(context)).digest('hex');
const versions = ['0.2.1-rc.2', '0.3.0-rc.4'];
const commits = [
  '687f282e8625c6b8d11ff58211a90524be2e4317',
  '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
];
const baselineHead = 'f9c7afb07b4a09e56d343abfc893ce6bae5c4c31';
const distributionPath = 'apps/worker/dsh/distribution.json';
const profileNames = [
  'allrice-restricted',
  'guest',
  'ordinary-employee',
  'person-vm',
  'technical-employee',
  'upstream-default',
  'web-client',
  'worker',
];
const nativeModelHeader = (name) =>
  name.startsWith('x-') || name === 'authorization';
const compare = (left, right, message) =>
  assert.deepEqual(left, right, message);

export async function verifyU4ReleaseEvidence({
  releaseEvidence,
  root,
  candidate,
  evidence,
  baseline,
  current,
}) {
  assert(
    candidate && evidence && current.diskEndpoints?.length,
    'candidate workspace',
  );
  compare([baseline.version, current.version], versions, 'U4 versions');
  const workspace = await realpath(candidate);
  const git = (...args) =>
    execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
  assert.equal(git('status', '--porcelain'), '', 'candidate must be clean');
  const manifest = await readJson(resolve(releaseEvidence));
  assert.equal(manifest.schemaVersion, 1, 'release evidence version');
  compare(
    [manifest.head, manifest.tree, manifest.base],
    [
      git('rev-parse', 'HEAD').trim(),
      git('rev-parse', 'HEAD^{tree}').trim(),
      baselineHead,
    ],
    'release Git identity',
  );
  git('merge-base', '--is-ancestor', baselineHead, manifest.head);
  assert.equal(await digest(resolve(evidence)), manifest.evidenceSha256);
  const readBoundFile = async (claim) => {
    assert(
      claim && typeof claim.path === 'string' && !isAbsolute(claim.path),
      'evidence path',
    );
    const path = await realpath(resolve(workspace, claim.path));
    const local = relative(workspace, path);
    assert(
      local &&
        local !== '..' &&
        !isAbsolute(local) &&
        !local.startsWith('..' + sep),
      'evidence must stay in the candidate workspace',
    );
    assert.equal(await digest(path), claim.sha256, 'original evidence digest');
    return path;
  };
  const needed = [
    'package.json',
    'pnpm-lock.yaml',
    distributionPath,
    'packages/dsh-web-composition/cordis.patch.yml',
    'apps/worker/dsh/allrice-restricted.cordis.yml',
    'apps/worker/dsh/allrice-technical.cordis.yml',
  ];
  for (const path of needed)
    assert.equal(
      await readFile(resolve(root, path), 'utf8'),
      git('show', `${baselineHead}:${path}`),
      'reference source differs from the U4 baseline',
    );
  for (const [index, cwd] of [root, workspace].entries()) {
    const distribution = await readJson(resolve(cwd, distributionPath));
    const install = distribution.generations.find(
      ({ generation }) => generation === distribution.installedGeneration,
    );
    compare(
      [install?.version, install?.commit],
      [versions[index], commits[index]],
      'distribution identity',
    );
  }
  compare(
    [
      current.reference?.distributionCommit,
      (await readJson(evidence)).distributionCommit,
    ],
    commits,
    'capture distribution identities',
  );
  const runtime = current.runtime?.artifacts;
  for (const name of [
    'worker',
    'web-client',
    'principal',
    'guest',
    'person-vm',
  ]) {
    assert.equal(
      manifest.artifacts[name]?.sha256,
      runtime?.[name]?.sha256,
      'captured artifact identity',
    );
    await readBoundFile(manifest.artifacts[name]);
  }
  for (const [index, side] of ['reference', 'candidate'].entries()) {
    const actual = side === 'reference' ? current.reference : current;
    const entries = manifest.observations[side];
    compare(
      Object.keys(entries).sort(),
      profileNames,
      'release Profile coverage',
    );
    for (const profile of profileNames) {
      const item = entries[profile];
      const [receiptPath, networkPath, graphPath] = await Promise.all([
        readBoundFile(item.receipt),
        readBoundFile(item.network),
        item.graph && readBoundFile(item.graph),
      ]);
      const [receipt, network, graph] = await Promise.all([
        readJson(receiptPath),
        readJson(networkPath),
        graphPath && readJson(graphPath),
      ]);
      const observed = actual.profiles[profile];
      const cap = graph?.capability ?? receipt.capabilities;
      const platform = graph?.context.platform ?? receipt.platform;
      const arch = graph?.context.arch ?? receipt.arch;
      compare(
        [receipt.version, receipt.node, receipt.kind ?? receipt.profile],
        [versions[index], index === 0 ? 'v22.23.2' : 'v24.22.3', profile],
        'observed runtime and role',
      );
      compare(
        item.context,
        {
          profile,
          os: platform,
          arch,
          policy:
            'credential-free isolated ordinary session and synthetic loopback model',
          ...(observed.accountGoalEnabled !== undefined && {
            accountGoalEnabled: observed.accountGoalEnabled,
          }),
        },
        'capture startup conditions',
      );
      assert.equal(contextDigest(item.context), observed.contextSha256);
      compare(
        observed.capabilities,
        {
          tools: cap.tools,
          promptSha256: cap.promptSha256,
          commands: cap.commands,
          shortcuts: cap.shortcuts ?? [],
          rpc: cap.rpc,
          mcpProviders: cap.visibleMcpServers,
          internalRequests: cap.internalRequests ?? [],
        },
        'observed native capabilities',
      );
      const rawPlugins = graph?.plugins ?? receipt.plugins;
      const identities = (rows) =>
        rows
          .map(({ id, package: name }) =>
            JSON.stringify([id, name ?? 'cordis:group']),
          )
          .sort();
      compare(
        identities(observed.plugins.filter(({ state }) => state === 'enabled')),
        identities(
          rawPlugins.filter(
            (plugin) =>
              plugin.id !== 'include' &&
              !plugin.configuredDisabled &&
              !(plugin.configuredDisabled === null && plugin.disabled) &&
              (plugin.enabled ?? plugin.fiber === '2'),
          ),
        ),
        'all enabled plugins must match the original runtime',
      );
      const requests = receipt.egress ?? [];
      const outbound = actual.outbound.observations.filter(
        (row) => row.profile === profile && row.state !== 'disabled',
      );
      assert.equal(
        network.http.length,
        requests.length,
        'record the entire request sample',
      );
      assert(
        network.sockets.every(
          ({ host, unix }) =>
            unix || ['127.0.0.1', '::1', 'localhost'].includes(host),
        ),
        'unexpected socket destination',
      );
      const paths = network.http.map(({ origin, path }) => {
        assert.equal(
          new URL(origin).hostname,
          '127.0.0.1',
          'unexpected request destination',
        );
        return path;
      });
      compare(
        requests.map(({ path }) => path),
        paths,
        'loopback receiver receipts',
      );
      compare(
        outbound.length,
        requests.length,
        'release egress must match the request sample',
      );
      for (const request of requests) {
        assert(
          !request.fields.includes('dsh_plugin_packages'),
          'observed plugin inventory egress',
        );
        const managed = request.path === '/v1/stream';
        assert(managed || request.path === '/v1/messages');
        const id = managed ? 'allrice-profile-model-gateway' : 'llm-deepseek';
        const purpose =
          request.purpose ??
          (request.fields.includes('tools')
            ? 'employee-turn'
            : 'session-title');
        const fields = [
          ...request.fields,
          ...request.headers
            .filter(nativeModelHeader)
            .map((name) => 'header.' + name),
        ].sort();
        const row = outbound.find(
          (entry) => entry.id === id && entry.purpose === purpose,
        );
        compare(
          row?.destinations,
          ['local'],
          'authorized model request destination',
        );
        compare(
          row?.fields.slice().sort(),
          fields,
          'authorized model request fields',
        );
        compare(
          row?.surface,
          'model-requests',
          'authorized model request classification',
        );
        compare(
          row?.conditions.slice().sort(),
          [
            managed
              ? 'managed-model-call-reference'
              : 'credential-and-model-authorized',
            'synthetic-loopback',
          ],
          'authorized model request conditions',
        );
      }
    }
  }
  return { head: manifest.head, tree: manifest.tree };
}
