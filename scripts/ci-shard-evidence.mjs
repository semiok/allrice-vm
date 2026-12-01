import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const integrationShards = {
  'tenant-workbench-browser': ['layout', 'standalone', 'mixed', 'postgres'],
  'developer-bootstrap': ['setup', 'dispatch', 'schedules', 'business'],
};

export function shardArtifact(gate, shard, attempt) {
  return `ci-shard-${gate}-${shard}-${attempt}`;
}

const batchRecords = [
  'batch.json',
  'receipt.json',
  'batch.json.instances.json',
  'vitest.json',
];
const batchDirectory = /^(?:explicit|browser(?:\+db)?|db)-[\w-]+$/;

export function missingShardCollections(gate, attempt, files, head) {
  const missing = [];
  for (const shard of integrationShards[gate]) {
    const artifact = shardArtifact(gate, shard, attempt);
    const manifest = files[artifact + '/shard-manifest.json'];
    if (
      manifest?.head !== head ||
      !Array.isArray(manifest.batches) ||
      !manifest.batches.length ||
      new Set(manifest.batches).size !== manifest.batches.length ||
      !manifest.batches.every(
        (path) => typeof path === 'string' && batchDirectory.test(path),
      )
    ) {
      missing.push(artifact + '/shard-manifest.json');
      continue;
    }
    for (const path of manifest.batches)
      for (const record of batchRecords) {
        const key = artifact + '/' + path + '/' + record;
        if (!files[key]) missing.push(key);
      }
    const declared = new Set(
      manifest.batches.map((path) => artifact + '/' + path + '/batch.json'),
    );
    for (const path of Object.keys(files))
      if (
        path.startsWith(artifact + '/') &&
        path.endsWith('/batch.json') &&
        !declared.has(path)
      )
        missing.push(path + ' (unlisted)');
  }
  return missing;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [, , gate, attempt] = process.argv;
  const root = '.local/integration-collection';
  const paths = readdirSync(root, { recursive: true });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (gate === 'record') {
    const batches = paths
      .filter((path) => path.endsWith('/batch.json'))
      .map((path) => path.slice(0, -'/batch.json'.length));
    if (!batches.length) throw Error('No original CI test batches');
    writeFileSync(
      join(root, 'shard-manifest.json'),
      JSON.stringify({ head, batches }) + '\n',
      { flag: 'wx' },
    );
  } else {
    const files = Object.fromEntries(
      paths
        .filter((path) =>
          [...batchRecords, 'shard-manifest.json'].some((name) =>
            path.endsWith('/' + name),
          ),
        )
        .map((path) => [
          path,
          JSON.parse(readFileSync(join(root, path), 'utf8')),
        ]),
    );
    const missing = missingShardCollections(gate, Number(attempt), files, head);
    if (missing.length)
      throw Error('Missing CI shard originals: ' + missing.join(', '));
    const source = readFileSync('.local/repository-ci/source.json', 'utf8');
    for (const shard of integrationShards[gate]) {
      const artifact = shardArtifact(gate, shard, attempt);
      const proof = readFileSync(
        join(root, artifact, 'shard-source.json'),
        'utf8',
      );
      const before = readFileSync(
        join(root, artifact, 'shard-before.json'),
        'utf8',
      );
      if (proof !== source || before !== source)
        throw Error('Mismatched CI shard source: ' + artifact);
      for (const path of files[artifact + '/shard-manifest.json'].batches) {
        const prefix = artifact + '/' + path + '/';
        const batch = files[prefix + 'batch.json'];
        const receipt = files[prefix + 'receipt.json'];
        const instances = files[prefix + 'batch.json.instances.json'];
        const vitest = files[prefix + 'vitest.json'];
        if (
          batch.head !== head ||
          receipt.head !== head ||
          receipt.complete !== true ||
          receipt.exitCode !== 0 ||
          instances.complete !== true ||
          !Array.isArray(instances.errors) ||
          instances.errors.length ||
          vitest.success !== true
        )
          throw Error('Incomplete or mismatched CI shard batch: ' + prefix);
      }
    }
  }
}
