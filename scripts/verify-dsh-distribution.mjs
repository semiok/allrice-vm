import {
  collectPrivateDshImports,
  distributionFacts,
  upstreamProvenance,
  verifyDshClientSourceEntries,
  verifyNativeSessionReplay,
} from './dsh-distribution-facts.mjs';
import { readReplayContract } from './dsh-golden-replay-contract.mjs';
import { verifyStockDshLayout } from './verify-dsh-controlled-patches.mjs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, posix, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import {
  readImporterManifests,
  verifyDshSingleGeneration,
} from './verify-dsh-single-generation.mjs';

const root = resolve(import.meta.dirname, '..');

async function json(path) {
  return JSON.parse(await readFile(resolve(root, path), 'utf8'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const [
  upstream,
  distribution,
  ledger,
  profile,
  runtimePin,
  platformEmployeeContract,
  compatibility,
  reuseDecisions,
  workspace,
  lock,
] = await Promise.all([
  json('apps/worker/dsh/upstream.json'),
  json('apps/worker/dsh/distribution.json'),
  json('apps/worker/dsh/patch-ledger.json'),
  readFile(
    resolve(root, 'apps/worker/dsh/allrice-restricted.cordis.yml'),
    'utf8',
  ),
  readFile(
    resolve(root, 'apps/worker/src/harness/dsh-distribution.ts'),
    'utf8',
  ),
  readFile(
    resolve(root, 'packages/contracts/src/platform-employees.ts'),
    'utf8',
  ),
  json('apps/worker/dsh/compatibility.json'),
  readFile(
    resolve(root, 'docs/architecture/dsh-reuse-and-replacement.md'),
    'utf8',
  ),
  readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8').then(parse),
  readFile(resolve(root, 'pnpm-lock.yaml'), 'utf8').then(parse),
]);

const { installed, candidate } = distributionFacts(distribution);
await Promise.all([
  verifyDshClientSourceEntries(root, installed.version, compatibility),
  verifyNativeSessionReplay(root, distribution, compatibility),
]);

assert(
  isDeepStrictEqual(upstream, upstreamProvenance(distribution)),
  'upstream provenance must be generated from the installed distribution',
);
assert(
  distribution.promotionPolicy?.automaticProductionPromotion === false,
  'DSH must never promote automatically to production',
);
assert(
  runtimePin.includes('DSH_INSTALLED_DISTRIBUTION.version') &&
    runtimePin.includes('DSH_INSTALLED_DISTRIBUTION.generation') &&
    platformEmployeeContract.includes('DSH_INSTALLED_DISTRIBUTION.generation'),
  'runtime version guard must match the installed distribution',
);
assert(
  ledger.schemaVersion === 2 &&
    Array.isArray(ledger.patches) &&
    Object.keys(ledger).sort().join(',') === 'patches,schemaVersion',
  'invalid patch ledger',
);
const generationInventory = await verifyDshSingleGeneration({
  root,
  workspace,
  lock,
  manifests: await readImporterManifests(root, lock),
  version: installed.version,
});
await verifyStockDshLayout(root, installed.version);
const realRoot = await realpath(root);
const ledgerIds = new Set();
for (const patch of ledger.patches) {
  assert(
    typeof patch.id === 'string' && patch.id && !ledgerIds.has(patch.id),
    `missing or duplicate ledger ID ${patch.id}`,
  );
  ledgerIds.add(patch.id);
  const path = String(patch.path ?? '');
  const inRepository =
    path !== '' &&
    !isAbsolute(path) &&
    posix.normalize(path) === path &&
    !path.startsWith('../') &&
    !path.startsWith('patches/') &&
    !path.split('/').includes('node_modules');
  assert(
    patch.upstreamVersion === installed.version &&
      patch.kind === 'protocol-extension' &&
      inRepository &&
      // A symlink must not lead outside the repository or into node_modules.
      (await realpath(resolve(root, path)).then(
        async (target) =>
          target.startsWith(realRoot + sep) &&
          !target.split(sep).includes('node_modules') &&
          (await stat(target)).isFile(),
        () => false,
      )),
    `ledger entry ${patch.id} must be an extension of the installed DSH in an AllRice source file`,
  );
  assert(
    reuseDecisions.includes(`\`${patch.id}\``),
    `DSH reuse decisions are missing patch ${patch.id}`,
  );
}
assert(
  ledger.patches.some(
    (patch) =>
      patch.id === 'allrice-jsonrpc-lifecycle-v1' &&
      patch.upstreamVersion === installed.version,
  ),
  'AllRice protocol extension must be recorded against the approved upstream',
);
assert(
  !profile.includes('@deepseek-ai/dsh-sdk-jsonrpc-server'),
  'restricted profile must leave JSON-RPC ownership to the AllRice protocol adapter',
);

assert(
  compatibility.schemaVersion === 1 && compatibility.harness === 'dsh',
  'invalid DSH compatibility manifest',
);
assert(
  compatibility.runtimeProfile === `apps/worker/dsh/${installed.profile}`,
  'compatibility manifest must point at the governed runtime profile',
);
assert(
  compatibility.sessionFormat.endsWith(`@${installed.version}`),
  'session format must be recorded against the approved DSH version',
);
assert(
  compatibility.productionSkillSources?.length === 1 &&
    compatibility.productionSkillSources[0] === 'allrice-published-runtime' &&
    compatibility.excludedSkillSources?.includes(
      'dsh-repository-development-skills',
    ),
  'production Skill sources must exclude DSH repository development Skills',
);

const importedPrivate = await collectPrivateDshImports(root);
const declaredPrivate = new Set(
  (compatibility.privateInterfaces ?? []).map((entry) => {
    assert(
      entry.upstreamVersion === installed.version &&
        ledgerIds.has(entry.ledgerId),
      `private DSH interface ${entry.id} must be owned by a ledger entry of the installed DSH`,
    );
    return `${entry.upstreamInterface} ${entry.adapter}`;
  }),
);
assert(
  [...importedPrivate.keys()].every((key) => declaredPrivate.has(key)) &&
    [...declaredPrivate].every((key) => importedPrivate.has(key)),
  `private DSH imports must match compatibility.json privateInterfaces: ${[
    ...importedPrivate.keys(),
  ].join(', ')}`,
);

const requiredReplayScenarios = [
  'ordinary-chat',
  'search',
  'skill',
  'tool',
  'attachment',
  'cancel',
  'recovery',
  'compaction',
  'legacy-official-migration',
  'legacy-format-refusal',
  'durable-question-restart',
  'native-progress-decision',
  'journal-contract-surfaces',
  'journal-corpus-versions',
  'journal-replay-tool',
  'journal-replay-question',
  'journal-replay-continued',
  'journal-replay-bootstrap-reference',
  'journal-contract-writers',
  'journal-corpus-integrity',
  'journal-control-corpus-versions',
  'journal-control-corpus-integrity',
  'journal-replay-control-once',
  'journal-replay-control-recurring',
  'journal-replay-control-once-cancel',
  'journal-replay-control-recurring-update',
  'journal-replay-control-recurring-delete',
];
const replay = await readReplayContract(
  root,
  compatibility,
  requiredReplayScenarios,
);

for (const pluginId of compatibility.configurationTree ?? []) {
  assert(
    profile.includes(`- id: ${pluginId}`),
    `recorded DSH configuration is missing ${pluginId}`,
  );
}

const allowedProfilePackages = new Set(
  [
    'credentials-local',
    'authorization',
    'attachment-local',
    'llm-pi-ai',
    'deepseek-auth',
    'llm-deepseek-api-key',
    'session-store',
    'session-data-persisted',
    'session-title',
    'system-prompt',
    'tools',
    'tool-registry-native',
    'web',
    'agent',
    'fs-local',
    'working-directory',
    'agent-loop',
    'skill',
    'tool-skill',
    'session-persistence-jsonl',
    'session-checkpoint-policy',
    'llm-retry',
    'tool-call-timeout-policy',
    'repeat-tool-reminder',
    'user-questions',
    'tool-ask-user',
    'tool-todo',
    'session-projection',
    'session-query-sqlite',
    'subagent',
    'subagent-spawn-in-process',
    'subagent-fork-in-process',
    'tool-subagent',
    'tool-subagent-control',
    'user-approval',
    'token-meter',
    'compaction-tool-result-pruner',
    'compaction-basic',
  ].map((name) => `@deepseek-ai/dsh-${name}`),
);
allowedProfilePackages.add('@deepseek-ai/cordis-plugin-timer');
const profilePlugins = parse(profile, {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => value }],
});
const modelProjection = './allrice-mcp-model-projection.mjs';
const llmEntries = profilePlugins.filter(({ id }) => id === 'llm');
assert(
  llmEntries.length === 1 &&
    llmEntries[0].name === modelProjection &&
    llmEntries[0].disabled !== true &&
    llmEntries[0].config === undefined,
  'the restricted model dispatcher must project the current MCP catalog',
);
const disabledComputerUse = new Map([
  ['ui-cua', '@deepseek-ai/dsh-cua'],
  ['cua-runtime', '@deepseek-ai/dsh-cua/runtime-group'],
]);
for (const [id, name] of disabledComputerUse) {
  const entries = profilePlugins.filter((entry) => entry.id === id);
  assert(
    entries.length === 1 &&
      entries[0].name === name &&
      entries[0].disabled === true &&
      (id !== 'ui-cua' || entries[0].config?.enabled === false),
    `restricted computer-use plugin must be explicitly disabled: ${id}`,
  );
}
for (const plugin of profilePlugins)
  assert(
    allowedProfilePackages.has(plugin.name) ||
      (plugin.id === 'llm' && plugin.name === modelProjection) ||
      (disabledComputerUse.get(plugin.id) === plugin.name &&
        plugin.disabled === true),
    `unapproved restricted plugin: ${plugin.name}`,
  );
assert(
  profile.includes('agents: []'),
  'the restricted loop must not create automatic agents',
);

console.log(
  JSON.stringify({
    status: 'ok',
    installedGeneration: installed.generation,
    generation: installed.generation,
    version: installed.version,
    ...generationInventory,
    candidate: candidate?.generation ?? null,
    rollback: null,
    wireProtocol: compatibility.wireProtocol,
    sessionFormat: compatibility.sessionFormat,
    goldenReplayScenarios: replay.checks.map(({ id }) => id),
    goldenReplaySamples: Object.keys(replay.samples),
    goldenReplayPrivateEvents: Object.keys(replay.privateEvents),
    goldenReplayExecution: 'not-run-by-this-command',
  }),
);
