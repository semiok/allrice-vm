import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

/** One installed composition. */
export function distributionFacts(distribution) {
  assert.equal(
    distribution.schemaVersion,
    2,
    'DSH distribution schema must be v2',
  );
  const generations = distribution.generations;
  assert.ok(Array.isArray(generations) && generations.length > 0);
  const byId = new Map();
  for (const generation of generations) {
    assert.match(generation.generation, /^dsh-[a-z0-9.-]+$/);
    assert.match(generation.version, /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/);
    assert.match(generation.commit, /^[a-f0-9]{40}$/);
    assert.equal(
      generation.generation,
      `dsh-${generation.version}-${generation.commit.slice(0, 7)}`,
    );
    assert.equal(typeof generation.frozenProfileAllowed, 'boolean');
    if (generation.sourceArchiveSha256 !== null)
      assert.match(generation.sourceArchiveSha256, /^[a-f0-9]{64}$/);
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
    installed.frozenProfileAllowed && installed.sourceArchiveSha256,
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

export function renderDistributionFacts(distribution) {
  const facts = distributionFacts(distribution);
  const value = (name, data) =>
    `export const ${name} = ${JSON.stringify(data, null, 2)} as const;`;
  return [
    '// Generated from apps/worker/dsh/distribution.json; run pnpm dsh:generate.',
    value('DSH_INSTALLED_DISTRIBUTION', facts.installed),
    value('DSH_UPGRADE_CANDIDATE', facts.candidate),
    '',
  ].join('\n\n');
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
