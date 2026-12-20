import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  digestCaptureFile as digest,
  readU4ReleasedWebStage,
  u4BaselineHead as baselineHead,
  u4ProfileArtifactIdentity,
  u4ProfileInstallation,
  u4SourceIdentity,
  u4WebStageIdentity,
  verifyU4WorkerStage,
} from './dsh-upgrade-capture-identity.mjs';
import { source as guestSource } from './person-vm-image/verify.mjs';

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const contextDigest = (context) =>
  createHash('sha256').update(JSON.stringify(context)).digest('hex');
const versions = ['0.2.1-rc.2', '0.3.0-rc.4'];
const commits = [
  '687f282e8625c6b8d11ff58211a90524be2e4317',
  '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
];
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
const webRole = (profile) =>
  ['web-client', 'ordinary-employee', 'guest', 'person-vm'].includes(profile);
const nativeModelHeader = (name) =>
  name.startsWith('x-') || name === 'authorization';
const u4ModelPurposes = new Set([
  'employee-turn',
  'session-title',
  'compaction',
]);
const compare = (left, right, message) =>
  assert.deepEqual(left, right, message);
export const deniedProfileSurfacePatterns = {
  'computer-use':
    /\b(?:cua|computer[ -]?(?:use|control|click|screenshot|type)|desktop[ -]?control|frame[ -]?forwarding|shared[ -]?texture|app[ -]?cast|screen[ -]?cast)\b/i,
  'plugin-installation':
    /\b(?:action[ -]?cards|(?:creation|plugin)[ -]?recommendations|entry[ -]?customization|plugin[ -]?registry[ -]?probe)\b/i,
  'plugin-inventory': /\bplugin[ -]?package[ -]?inventory\b/i,
  'cloud-audio':
    /\b(?:cloud[ -]?audio|voice[ -]?input|speech[ -]?to[ -]?text|text[ -]?to[ -]?speech|audio[ -]?transcri\w*|speech[ -]?(?:transcribe|configure))\b/i,
  'remote-pairing':
    /\b(?:device[ -]?(?:hub|info|pair\w*)|remote[ -]?(?:connection|pair\w*|relay)|cross[ -]?device|authentication[ -]?token|pairing)\b/i,
};
const deniedCandidateModule =
  /\b(?:upstream-skills|skill-office|account-notifications)\b/u;

export function normalizeProfileIdentity(id) {
  return id
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[/:_.]/g, '-')
    .toLowerCase();
}

function forbiddenProfileEntry(id) {
  const name = normalizeProfileIdentity(id);
  return Object.values(deniedProfileSurfacePatterns).some((surface) =>
    surface.test(name),
  );
}

export function summarizeU4ModelTraffic(profile, requests) {
  const groups = new Map();
  for (const request of requests) {
    assert(
      !request.fields.includes('dsh_plugin_packages'),
      'observed plugin inventory egress',
    );
    const managed = request.path === '/v1/stream';
    assert(
      managed || request.path === '/v1/messages',
      'unexpected model route',
    );
    const id = managed ? 'allrice-profile-model-gateway' : 'llm-deepseek';
    const { purpose } = request;
    assert(
      u4ModelPurposes.has(purpose),
      'missing or unverified native model purpose',
    );
    const key = JSON.stringify([id, purpose]);
    let group = groups.get(key);
    if (!group) {
      group = {
        profile,
        id,
        purpose,
        surface: 'model-requests',
        state: 'enabled',
        conditions: [
          managed
            ? 'managed-model-call-reference'
            : 'credential-and-model-authorized',
          'synthetic-loopback',
        ],
        destinations: ['local'],
        fields: new Set(),
      };
      groups.set(key, group);
    }
    for (const field of request.fields) group.fields.add(field);
    for (const header of request.headers.filter(nativeModelHeader))
      group.fields.add('header.' + header);
  }
  return [...groups.values()].map(({ fields, ...row }) => ({
    ...row,
    fields: [...fields].sort(),
  }));
}

export function verifyU4ModelRequestCorrelation(
  requests,
  { http, nativeCalls },
) {
  const invocationPurposes = new Map();
  for (const { invocationId, purpose } of nativeCalls) {
    assert(
      invocationId && !invocationPurposes.has(invocationId),
      'unique native model invocation',
    );
    assert(
      u4ModelPurposes.has(purpose),
      'missing or unverified native model purpose',
    );
    invocationPurposes.set(invocationId, purpose);
  }
  const requestsSeen = new Set();
  const identity = ({ requestId, invocationId, purpose, method, path }) => {
    assert(
      requestId && !requestsSeen.has(requestId),
      'unique HTTP request receipt',
    );
    requestsSeen.add(requestId);
    assert.equal(
      purpose,
      invocationPurposes.get(invocationId),
      'original native invocation purpose',
    );
    assert(
      u4ModelPurposes.has(purpose),
      'missing or unverified native model purpose',
    );
    return [requestId, invocationId, purpose, method, path];
  };
  const originals = http.map((sample) => {
    assert.equal(
      new URL(sample.origin).hostname,
      '127.0.0.1',
      'unexpected request destination',
    );
    return identity(sample);
  });
  requestsSeen.clear();
  compare(
    requests.map(identity).sort(),
    originals.sort(),
    'individual loopback receiver receipts',
  );
}

export function verifyU4ModelTraffic(profile, requests, observations) {
  const canonical = (rows) =>
    rows
      .map((row) =>
        JSON.stringify([
          row.profile,
          row.id,
          row.purpose,
          row.surface,
          row.state,
          row.fields.slice().sort(),
          row.conditions.slice().sort(),
          row.destinations.slice().sort(),
        ]),
      )
      .sort();
  compare(
    canonical(observations),
    canonical(summarizeU4ModelTraffic(profile, requests)),
    'release egress observations must match all receiver requests',
  );
}

export function verifyU4CaptureBinding(capture, expected, companions) {
  assert.match(
    capture?.runId ?? '',
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u,
  );
  compare(
    { ...capture, runId: undefined },
    { ...expected, runId: undefined },
    'current capture source and installation',
  );
  for (const part of companions)
    compare(part, capture, 'all capture parts must come from one runtime');
}

export const u4ProbeSessionId = (runId) => 'met309-' + runId;
export const u4ProbePrompt = (sessionId) =>
  'MET309 observation for ' + sessionId;

export function verifyU4NativeProbe({ sessionId, events }) {
  assert(
    typeof sessionId === 'string' && sessionId.length,
    'native probe session',
  );
  const containsText = (message, text) =>
    message.content.some(
      (block) => block.type === 'text' && block.text === text,
    );
  const starts = events.filter((event) => event.type === 'turn/start');
  const ends = events.filter((event) => event.type === 'turn/end');
  assert(
    starts.length === 1 && ends.length === 1,
    'one completed native probe turn',
  );
  const [start] = starts;
  const [end] = ends;
  const turn = start.data.turn;
  const input = events.find(
    ({ type, data }) =>
      type === 'user/message' &&
      data.role === 'user' &&
      data.source.kind === 'user' &&
      containsText(data, u4ProbePrompt(sessionId)),
  );
  const output = events.find(
    ({ type, data }) =>
      type === 'assistant/message' &&
      data.turn === turn &&
      data.message.role === 'assistant' &&
      data.message.source.kind === 'model' &&
      containsText(data.message, 'MET309_LOCAL_RECEIPT'),
  );
  assert(
    input?.data.id &&
      output?.data.message.id &&
      start.seq < input.seq &&
      input.seq < output.seq &&
      output.seq < end.seq &&
      end.data.turn === turn &&
      end.data.reason.kind === 'completed' &&
      !events.some(({ type }) => type === 'assistant/attempt'),
    'native probe did not commit its reply and completed turn',
  );
}

export function verifyU4CaptureResult(
  profile,
  side,
  receipt,
  graph,
  result,
  inputs,
) {
  assert.equal(
    result.exitCode,
    0,
    'Profile capture did not finish successfully',
  );
  compare(result.inputs, inputs, 'completed Profile capture files');
  if (profile === 'upstream-default') return;
  if (graph) {
    assert.equal(
      receipt.cUaAndRecommendationTools,
      0,
      'forbidden tool in Profile',
    );
    compare(
      receipt.recommendationAndCuaModules,
      [],
      'forbidden observed client module',
    );
    assert(
      graph.capability.knownClientModules.every(
        (id) =>
          id === '@deepseek-ai/dsh-host-authentication-token' ||
          (!forbiddenProfileEntry(id) &&
            (side !== 'candidate' ||
              !deniedCandidateModule.test(normalizeProfileIdentity(id)))),
      ),
      'forbidden module in effective client graph',
    );
    assert(
      receipt.activeCuaOrRecommendationPlugins.every(
        (id) =>
          side === 'reference' && id === 'plugin-package-inventory-deepseek',
      ),
      'forbidden active Profile plugin',
    );
    if (profile === 'ordinary-employee') {
      assert.equal(
        receipt.modelAcknowledged,
        true,
        'native prompt was not accepted',
      );
      assert.equal(
        receipt.nativeReply,
        true,
        'native model reply was not delivered',
      );
    }
  } else {
    assert.equal(
      receipt.nativeProbe?.sessionId,
      u4ProbeSessionId(receipt.capture.runId),
      'native probe must belong to the captured session',
    );
    verifyU4NativeProbe(receipt.nativeProbe);
    compare(receipt.checks.activeDenied, [], 'forbidden active Profile plugin');
    compare(receipt.checks.toolsDenied, [], 'forbidden tool in Profile');
  }
  if (side === 'candidate') {
    const capability = graph?.capability ?? receipt.capabilities;
    const tools = (capability.tools ?? []).map(({ name }) => name);
    const entries = [
      ...tools,
      ...(capability.commands ?? []),
      ...(capability.shortcuts ?? []),
      ...(capability.rpc ?? []),
      ...(capability.visibleMcpServers ?? []),
      ...(capability.internalRequests ?? []),
    ];
    assert(
      !tools.includes('plugin_manager') &&
        entries.every((id) => !forbiddenProfileEntry(id)),
      'forbidden capability in effective Profile',
    );
  }
}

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
  assert.equal(manifest.schemaVersion, 3, 'release evidence version');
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
  const loadedArtifacts = {};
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
    loadedArtifacts[name] = await readBoundFile(manifest.artifacts[name]);
  }
  loadedArtifacts['account-web'] = await readBoundFile(
    manifest.artifacts['account-web'],
  );
  const build = await readJson(await readBoundFile(manifest.hostBuild));
  const candidateSource = u4SourceIdentity(workspace);
  compare(build.source, candidateSource, 'host build source identity');
  for (const [name, path] of [
    ['worker', 'apps/worker/dist/index.js'],
    [
      'principal',
      'packages/d-entry-principal/lib/current-principal.manifest.json',
    ],
  ]) {
    assert.equal(
      loadedArtifacts[name],
      await realpath(resolve(workspace, path)),
    );
    compare(
      build.artifacts[name],
      manifest.artifacts[name],
      'host build artifact receipt',
    );
  }
  const maintenance = await readJson(await readBoundFile(build.maintenance));
  assert.equal(
    maintenance.sourceTree,
    candidateSource.tree,
    'worker build source tree',
  );
  const workerStage = await verifyU4WorkerStage(workspace);
  compare(build.workerStage, workerStage, 'production Worker staging receipt');
  const vm = await readJson(await readBoundFile(manifest.sealedVm));
  compare(
    [vm.source.artifactSha256, vm.disk.sha256],
    [runtime.guest.sha256, runtime['person-vm'].sha256],
    'sealed artifact and runtime disk',
  );
  compare(vm.source, guestSource, 'pinned sealed Guest identity');
  const guestRelease = dirname(loadedArtifacts.guest);
  for (const [file, sha256] of [
    ['descriptor.json', guestSource.descriptorSha256],
    ['manifest.json', guestSource.manifestSha256],
  ]) {
    await readBoundFile({
      path: relative(workspace, resolve(guestRelease, file)),
      sha256,
    });
  }
  const { accountNativeProfileRestrictions } = await import(
    pathToFileURL(
      resolve(
        workspace,
        'packages/contracts/dist/d-entry-account-workbench.js',
      ),
    ).href
  );
  const { compilePrincipalHost } = await import(
    pathToFileURL(resolve(workspace, 'packages/d-entry-principal/build.mjs'))
      .href
  );
  const compiledPrincipal = await compilePrincipalHost();
  const webStages = new Map();
  for (const role of ['web-client', 'account-web']) {
    const artifactPath = loadedArtifacts[role];
    const web = await readJson(artifactPath);
    const directory = dirname(artifactPath);
    compare(
      web.profileRestrictions ?? [],
      role === 'account-web' ? accountNativeProfileRestrictions : [],
      'released Web Profile restrictions',
    );
    compare(
      [web.source.head, web.source.dirty, web.nativeRelease.version],
      [candidateSource.head, false, versions[1]],
      'released Web source and version',
    );
    compare(
      [
        web.profileRuntime.platform,
        web.profileRuntime.diskSha256,
        web.profileRuntime.candidateSha256,
      ],
      ['linux/arm64', runtime['person-vm'].sha256, manifest.sealedVm.sha256],
      'released Web ran on the sealed Linux Guest',
    );
    assert(web.files?.length, 'released Web artifact members');
    for (const file of web.files)
      await readBoundFile({
        path: relative(workspace, resolve(directory, file.path)),
        sha256: file.sha256,
      });
    const { files, principal } = await readU4ReleasedWebStage(workspace, {
      directory,
      manifestSha256: manifest.artifacts[role].sha256,
    });
    assert.equal(
      principal,
      compiledPrincipal.source,
      'released Principal must match its compiled policy source',
    );
    webStages.set(role, u4WebStageIdentity(files, principal));
  }
  const sources = [u4SourceIdentity(workspace, baselineHead), candidateSource];
  const installations = [root, workspace];
  const artifactSha256 = Object.fromEntries(
    Object.entries(manifest.artifacts).map(([name, { sha256 }]) => [
      name,
      sha256,
    ]),
  );
  const runIds = new Set();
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
      assert.equal(
        Boolean(item.graph),
        webRole(profile) || profile === 'upstream-default',
        'required original Profile graph',
      );
      const [receiptPath, networkPath, graphPath, completionPath] =
        await Promise.all([
          readBoundFile(item.receipt),
          readBoundFile(item.network),
          item.graph && readBoundFile(item.graph),
          readBoundFile(item.completion),
        ]);
      const [receipt, network, graph, completion] = await Promise.all([
        readJson(receiptPath),
        readJson(networkPath),
        graphPath && readJson(graphPath),
        readJson(completionPath),
      ]);
      verifyU4CaptureBinding(
        receipt.capture,
        {
          schemaVersion: 1,
          profile,
          source: sources[index],
          artifacts:
            index === 0
              ? {}
              : u4ProfileArtifactIdentity(profile, artifactSha256, workerStage),
          installation: await u4ProfileInstallation(
            installations[index],
            profile,
          ),
        },
        [
          network.capture,
          completion.capture,
          ...(graph ? [graph.capture] : []),
        ],
      );
      verifyU4CaptureResult(profile, side, receipt, graph, completion, {
        receipt: item.receipt.sha256,
        network: item.network.sha256,
        ...(graph && { graph: item.graph.sha256 }),
      });
      if (index === 1 && webRole(profile)) {
        const role = profile === 'web-client' ? profile : 'account-web';
        compare(
          receipt.loadedWeb,
          webStages.get(role),
          'actual Profile and Principal staging',
        );
        assert.equal(
          receipt.principalReady,
          true,
          'released Principal did not register its endpoints',
        );
      }
      assert(
        !runIds.has(receipt.capture.runId),
        'each Profile must have a fresh run identity',
      );
      runIds.add(receipt.capture.runId);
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
      assert(
        network.sockets.every(
          ({ host, unix }) =>
            unix || ['127.0.0.1', '::1', 'localhost'].includes(host),
        ),
        'unexpected socket destination',
      );
      verifyU4ModelRequestCorrelation(requests, network);
      verifyU4ModelTraffic(profile, requests, outbound);
    }
  }
  return { head: manifest.head, tree: manifest.tree };
}
