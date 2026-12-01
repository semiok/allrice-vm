import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const integrationShards = {
  'tenant-workbench-browser': ['layout', 'standalone', 'mixed', 'postgres'],
  'developer-bootstrap': ['setup', 'dispatch', 'schedules', 'business'],
};

export function shardArtifact(gate, shard, attempt) {
  return `ci-shard-${gate}-${shard}-${attempt}`;
}

export function missingShardCollections(gate, attempt, paths) {
  return integrationShards[gate]
    .map((shard) => shardArtifact(gate, shard, attempt))
    .filter(
      (artifact) =>
        !paths.some(
          (path) =>
            path.startsWith(artifact + '/') && path.endsWith('/batch.json'),
        ),
    );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [, , gate, attempt] = process.argv;
  const root = '.local/integration-collection';
  const paths = readdirSync(root, { recursive: true });
  const missing = missingShardCollections(gate, Number(attempt), paths);
  if (missing.length)
    throw Error('Missing CI shard originals: ' + missing.join(', '));
  const source = readFileSync('.local/repository-ci/source.json', 'utf8');
  for (const shard of integrationShards[gate]) {
    const artifact = shardArtifact(gate, shard, attempt);
    const proof = readFileSync(
      join(root, artifact, 'shard-source.json'),
      'utf8',
    );
    if (proof !== source)
      throw Error('Mismatched CI shard source: ' + artifact);
  }
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  for (const path of paths.filter((path) => path.endsWith('/batch.json'))) {
    const batch = JSON.parse(readFileSync(join(root, path), 'utf8'));
    const receipt = JSON.parse(
      readFileSync(
        join(root, path.replace(/batch\.json$/, 'receipt.json')),
        'utf8',
      ),
    );
    if (
      batch.head !== head ||
      receipt.head !== head ||
      receipt.complete !== true ||
      receipt.exitCode !== 0
    )
      throw Error('Incomplete or mismatched CI shard receipt: ' + path);
  }
}
