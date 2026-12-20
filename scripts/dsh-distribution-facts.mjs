import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { dshClientSourceAliases } from '../apps/web/dsh-client-source-entries.mjs';
import { NATIVE_JOURNAL_CONTRACT } from '../packages/contracts/src/native-journal-contract.ts';

/** One installed composition. */
export function distributionFacts(distribution) {
  assert.equal(
    distribution.schemaVersion,
    2,
    'DSH distribution schema must be v2',
  );
  const generations = distribution.generations;
  const { upstream } = distribution;
  assert.equal(
    upstream?.license,
    'MIT',
    'approved DSH distribution must be MIT',
  );
  assert.match(upstream.repository, /^https:\/\/[^\s]+$/);
  assert.match(upstream.wireServerName, /^[\w-]+$/);
  assert.ok(Array.isArray(generations) && generations.length > 0);
  const byId = new Map();
  for (const generation of generations) {
    assert.match(generation.generation, /^dsh-[a-z0-9.-]+$/);
    assert.match(generation.version, /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/);
    assert.match(generation.commit, /^[a-f0-9]{40}$/);
    if (generation.sourceTree != null)
      assert.match(generation.sourceTree, /^[a-f0-9]{40}$/);
    assert.equal(
      generation.generation,
      `dsh-${generation.version}-${generation.commit.slice(0, 7)}`,
    );
    assert.equal(typeof generation.frozenProfileAllowed, 'boolean');
    if (generation.sourceArchiveSha256 !== null)
      assert.match(generation.sourceArchiveSha256, /^[a-f0-9]{64}$/);
    if (generation.cliEntrypointSha256 !== undefined)
      assert.match(generation.cliEntrypointSha256, /^[a-f0-9]{64}$/);
    assert.equal(generation.profile, 'allrice-restricted.cordis.yml');
    assert.ok(!byId.has(generation.generation), 'duplicate DSH generation');
    byId.set(generation.generation, generation);
  }
  const select = (pointer, required = true) => {
    const id = distribution[pointer];
    if (!required && id === null) return null;
    assert.ok(byId.has(id), `unknown DSH ${pointer}`);
    return byId.get(id);
  };
  const installed = select('installedGeneration');
  const candidate = select('upgradeCandidateGeneration', false);
  assert.ok(
    installed.frozenProfileAllowed &&
      installed.sourceArchiveSha256 &&
      installed.sourceTree,
    'installed generation must be pinned and allowed',
  );
  assert.equal(
    distribution.promotionPolicy.automaticProductionPromotion,
    false,
  );
  return {
    installed,
    candidate,
  };
}

export function renderDistributionFacts(distribution, compatibility = {}) {
  const facts = distributionFacts(distribution);
  const edges = compatibility.nativeSessionCompatibility ?? [];
  assert.ok(
    Array.isArray(edges),
    'expected reviewed session compatibility edges',
  );
  const generations = new Set(
    distribution.generations.map(({ generation }) => generation),
  );
  const seen = new Set();
  for (const edge of edges) {
    assert.ok(generations.has(edge.birthGeneration));
    assert.equal(edge.runtimeGeneration, facts.installed.generation);
    assert.notEqual(edge.birthGeneration, edge.runtimeGeneration);
    assert.ok(['account', 'restricted', 'technical'].includes(edge.profileId));
    assert.ok(
      Number.isSafeInteger(edge.birthJournalContract) &&
        edge.birthJournalContract > 0,
    );
    assert.ok(
      Number.isSafeInteger(edge.journalContract) &&
        edge.birthJournalContract <= edge.journalContract,
    );
    assert.match(edge.replayEvidence, /^sha256:[a-f0-9]{64}$/);
    const key = JSON.stringify([
      edge.birthGeneration,
      edge.runtimeGeneration,
      edge.profileId,
    ]);
    assert.ok(!seen.has(key), 'duplicate session compatibility edge');
    seen.add(key);
  }
  const value = (name, data) => {
    if (data === null) return `export const ${name} = null;`;
    // Keep the existing runtime contract shape. The source tree is provenance.
    const runtime = { ...data };
    delete runtime.sourceTree;
    return `export const ${name} = ${JSON.stringify(runtime, null, 2)} as const;`;
  };
  return [
    '// Generated from apps/worker/dsh/distribution.json; run pnpm dsh:generate.',
    value('DSH_INSTALLED_DISTRIBUTION', {
      ...facts.installed,
      ...(edges.length && { nativeSessionCompatibility: edges }),
    }),
    facts.candidate === facts.installed
      ? 'export const DSH_UPGRADE_CANDIDATE = DSH_INSTALLED_DISTRIBUTION;'
      : value('DSH_UPGRADE_CANDIDATE', facts.candidate),
    '',
  ].join('\n\n');
}

/** Bind an approved edge to its archived journals and replay requirements. */
export async function nativeSessionReplayDigest(root, edge) {
  const sha256 = (data) => createHash('sha256').update(data).digest('hex');
  const files = [];
  async function visit(path) {
    for (const entry of await readdir(resolve(root, path), {
      withFileTypes: true,
    })) {
      const child = path + '/' + entry.name;
      if (entry.isDirectory()) await visit(child);
      else {
        assert.ok(entry.isFile(), 'Non-regular replay evidence: ' + child);
        files.push(child);
      }
    }
  }
  for (const contract of new Set([
    edge.birthJournalContract,
    edge.journalContract,
  ]))
    await visit(
      'apps/worker/src/harness/fixtures/dsh-journal-v4/contract-' + contract,
    );
  files.push('scripts/dsh-golden-replay-requirements.json');
  const digests = await Promise.all(
    files
      .sort()
      .map(async (file) => [file, sha256(await readFile(resolve(root, file)))]),
  );
  return (
    'sha256:' +
    sha256(
      JSON.stringify([
        edge.birthGeneration,
        edge.runtimeGeneration,
        edge.profileId,
        edge.birthJournalContract,
        edge.journalContract,
        digests,
      ]),
    )
  );
}

export async function verifyNativeSessionReplay(
  root,
  distribution,
  compatibility,
) {
  renderDistributionFacts(distribution, compatibility);
  const edges = compatibility.nativeSessionCompatibility ?? [];
  if (distribution.generations.length > 1)
    assert.ok(
      edges.length,
      'missing reviewed cross-generation replay evidence',
    );
  for (const edge of edges) {
    assert.equal(edge.journalContract, NATIVE_JOURNAL_CONTRACT.current);
    assert.ok(edge.birthJournalContract >= NATIVE_JOURNAL_CONTRACT.readsFrom);
    assert.equal(
      edge.replayEvidence,
      await nativeSessionReplayDigest(root, edge),
    );
  }
}

export async function verifyDshClientSourceEntries(
  root,
  version,
  compatibility,
) {
  const sources = [...new Set(Object.values(dshClientSourceAliases))].sort();
  assert.deepEqual(compatibility.publicClientSourceEntries, sources);
  const require = createRequire(resolve(root, 'apps/web/package.json'));
  for (const specifier of sources) {
    const name = specifier.split('/src/', 1)[0];
    const manifest = require.resolve(name + '/package.json');
    const published = JSON.parse(await readFile(manifest, 'utf8'));
    assert.equal(published.version, version);
    assert.equal(published.exports?.['./src/*'], './src/*');
    const expected = resolve(manifest, '..', 'src/client/index.ts');
    assert.equal(require.resolve(specifier), expected);
    assert.ok(expected.startsWith(resolve(manifest, '..') + sep));
    assert.ok((await readFile(expected)).length > 0);
  }
}

/** Preserve the existing upstream.json shape for artifact and U0 consumers. */
export function upstreamProvenance(distribution) {
  const { installed } = distributionFacts(distribution);
  const { repository, license, wireServerName } = distribution.upstream;
  return {
    repository,
    version: installed.version,
    commit: installed.commit,
    tree: installed.sourceTree,
    license,
    sourceArchiveSha256: installed.sourceArchiveSha256,
    wireServerName,
  };
}

// Private DSH subpaths are exceptions to the public-seam rule. Every one that
// production code imports is listed with its owner, and nothing listed is stale.
// Module specifiers come from the TypeScript pre-processor, which sees static
// and dynamic imports, re-exports and require() but not comments or strings.
const privateSubpath =
  /^@deepseek-ai\/dsh(?:-[a-z0-9-]+)?\/(?:internal|lib|src|dist)(?:\/|$)/;
async function* productionSources(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (
        !['node_modules', 'dist', '.next', 'test', 'fixtures'].includes(
          entry.name,
        )
      )
        yield* productionSources(path);
    } else if (
      /\.(?:[cm]?js|[cm]?ts|[jt]sx)$/.test(entry.name) &&
      !/\.(?:test|spec)\./.test(entry.name)
    )
      yield path;
  }
}
export async function collectPrivateDshImports(root) {
  const { default: ts } = await import('typescript');
  const importedPrivate = new Map();
  for (const top of ['apps', 'packages', 'scripts'])
    for await (const file of productionSources(resolve(root, top)))
      for (const { fileName } of ts.preProcessFile(
        await readFile(file, 'utf8'),
        true,
        true,
      ).importedFiles)
        if (privateSubpath.test(fileName))
          importedPrivate.set(`${fileName} ${relative(root, file)}`, fileName);
  return importedPrivate;
}
