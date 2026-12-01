import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  dispatchShard,
  layoutFile,
  layoutPattern,
  layoutShards,
  postgresShard,
  standaloneShard,
  standaloneShards,
  validationShard,
  validationShards,
} from './ci-test-partitions.mjs';

export const integrationShards = {
  validate: validationShards,
  'tenant-workbench-browser': [
    ...layoutShards,
    ...standaloneShards,
    'mixed',
    'tenant-admin',
    'postgres',
    'postgres-b',
  ],
  'developer-bootstrap': [
    'setup',
    'dispatch',
    'dispatch-b',
    'schedules',
    'business',
  ],
};
export const standaloneBrowserPartitionStep =
  'Verify complete browser partitions including both standalone shards';
const previousBrowserShards = [
  ...layoutShards,
  'standalone',
  'companions',
  'mixed',
  'tenant-admin',
  'postgres',
];
const originalBrowserShards = ['layout', 'standalone', 'mixed', 'postgres'];
const previousBootstrapShards = ['setup', 'dispatch', 'schedules', 'business'];
export function shardsForGate(gate, job) {
  const names = (job?.steps ?? []).map((step) => step.name);
  if (gate === 'validate') {
    if (names.includes('Verify complete validate partitions'))
      return validationShards;
    if (names.includes('Require successful validate shards'))
      return ['native', 'unit-1', 'unit-2', 'unit-3'];
    return undefined;
  }
  if (gate === 'tenant-workbench-browser') {
    if (names.includes(standaloneBrowserPartitionStep))
      return integrationShards[gate];
    if (names.includes('Verify complete browser and PostgreSQL partitions'))
      return integrationShards[gate]
        .filter((shard) => shard !== 'standalone-b')
        .map((shard) => (shard === 'standalone-a' ? 'standalone' : shard));
    if (names.includes('Verify complete browser partitions'))
      return previousBrowserShards;
    return originalBrowserShards;
  }
  if (
    gate === 'developer-bootstrap' &&
    !names.includes('Verify complete bootstrap partitions')
  )
    return previousBootstrapShards;
  return integrationShards[gate];
}

export function shardArtifact(gate, shard, attempt) {
  return `ci-shard-${gate}-${shard}-${attempt}`;
}

const batchRecords = [
  'batch.json',
  'receipt.json',
  'batch.json.instances.json',
  'vitest.json',
];
const batchDirectory =
  /^(?:explicit|browser(?:\+db)?|db|dispatch|native|unit(?:-[123])?|layout)-[\w-]+$/;
const shardRecords = [
  'shard-before.json',
  'shard-source.json',
  'shard-manifest.json',
];

export function inspectShardCollections(
  gate,
  attempt,
  files,
  head,
  shards = integrationShards[gate],
) {
  const problems = [];
  const declared = new Set();
  const batchPaths = [];
  for (const shard of shards) {
    const artifact = shardArtifact(gate, shard, attempt);
    for (const record of shardRecords) declared.add(artifact + '/' + record);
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
      problems.push(artifact + '/shard-manifest.json');
      continue;
    }
    for (const path of manifest.batches) {
      batchPaths.push(artifact + '/' + path + '/batch.json');
      for (const record of batchRecords) {
        const key = artifact + '/' + path + '/' + record;
        declared.add(key);
        if (!files[key]) problems.push(key);
      }
    }
  }
  const recognized = new Set([...batchRecords, ...shardRecords]);
  for (const path of Object.keys(files))
    if (recognized.has(path.split('/').at(-1)) && !declared.has(path))
      problems.push(path + ' (unlisted)');
  return { problems, batchPaths };
}

function batchesForShard(gate, shard, attempt, files) {
  const artifact = shardArtifact(gate, shard, attempt);
  return (files[artifact + '/shard-manifest.json']?.batches ?? []).map(
    (directory) => artifact + '/' + directory + '/',
  );
}

export function verifyValidationPartitions(attempt, files, inventory) {
  if (!Array.isArray(inventory) || !inventory.length)
    throw Error('Missing validate test inventory');
  for (const shard of validationShards) {
    const [prefix, ...extra] = batchesForShard(
      'validate',
      shard,
      attempt,
      files,
    );
    const expected = inventory.filter(
      (file) => validationShard(file) === shard,
    );
    const batch = files[prefix + 'batch.json'];
    if (
      extra.length ||
      batch?.partial !== false ||
      JSON.stringify(batch.expected) !== JSON.stringify(expected)
    )
      throw Error('Incomplete validate partition: ' + shard);
  }
}

export function verifyLayoutPartitions(attempt, files) {
  let original;
  for (const shard of layoutShards) {
    const [prefix, ...extra] = batchesForShard(
      'tenant-workbench-browser',
      shard,
      attempt,
      files,
    );
    const batch = files[prefix + 'batch.json'];
    const instances = files[prefix + 'batch.json.instances.json']?.instances;
    if (
      extra.length ||
      !batch?.partial ||
      batch.layout !== shard ||
      batch.expected?.length !== 1 ||
      batch.expected[0] !== layoutFile ||
      !Array.isArray(instances)
    )
      throw Error('Missing layout partition: ' + shard);
    const pattern = new RegExp(layoutPattern(shard));
    let executed = 0;
    const collected = instances
      .map(({ id, name, selectionName, state, disposition }) => {
        if (typeof selectionName !== 'string')
          throw Error('Missing layout selection name: ' + name);
        const selected = pattern.test(selectionName);
        if (
          (selected && disposition === 'filtered') ||
          (!selected && state === 'passed')
        )
          throw Error('Incorrect layout case selection: ' + name);
        if (state === 'passed') {
          executed++;
        }
        // A platform/manual skip in its own shard must remain a skip when filtered.
        return JSON.stringify([id, name, selectionName]);
      })
      .sort();
    if (
      !executed ||
      new Set(collected).size !== collected.length ||
      (original && JSON.stringify(original) !== JSON.stringify(collected))
    )
      throw Error('Layout shards disagree on the collected cases');
    original = collected;
  }
}

export function verifyDatabasePartitions(gate, attempt, files, inventory) {
  const postgres = gate === 'tenant-workbench-browser';
  const group = postgres ? 'db' : 'dispatch';
  const partitionFor = postgres ? postgresShard : dispatchShard;
  const planned = postgres ? inventory.additions.db : inventory.files;
  const shards = postgres
    ? ['postgres', 'postgres-b']
    : ['dispatch', 'dispatch-b'];
  for (const shard of shards) {
    const batches = batchesForShard(gate, shard, attempt, files)
      .map((prefix) => files[prefix + 'batch.json'])
      .filter((batch) => batch?.group === group);
    const expected = planned.filter((file) => partitionFor(file) === shard);
    if (
      batches.length !== 1 ||
      !expected.length ||
      batches[0].shard !== shard ||
      batches[0].partial ||
      JSON.stringify(batches[0].expected) !== JSON.stringify(expected)
    )
      throw Error('Incomplete database partition: ' + shard);
  }
}

function verifyBrowserBatches(attempt, files, shard, planned) {
  const batches = batchesForShard(
    'tenant-workbench-browser',
    shard,
    attempt,
    files,
  ).map((prefix) => files[prefix + 'batch.json']);
  if (
    planned.some((batch) => !batch.length) ||
    batches.some((batch) => batch?.partial !== false) ||
    JSON.stringify(
      batches.map((batch) => JSON.stringify(batch.expected)).sort(),
    ) !== JSON.stringify(planned.map((batch) => JSON.stringify(batch)).sort())
  )
    throw Error('Incomplete ' + shard + ' browser batches');
  return batches;
}

export function verifyMixedPartitions(attempt, files, planned) {
  if (!Array.isArray(planned) || planned.length < 3)
    throw Error('Missing mixed browser plan');
  verifyBrowserBatches(attempt, files, 'mixed', planned);
}

export function verifyStandalonePartitions(attempt, files, inventory) {
  if (!Array.isArray(inventory.standalone) || inventory.standalone.length !== 3)
    throw Error('Missing standalone explicit browser plan');
  for (const shard of standaloneShards) {
    const expected = inventory.additions.browser.filter(
      (file) => standaloneShard(file) === shard,
    );
    const planned =
      shard === 'standalone-a'
        ? [expected, ...inventory.standalone]
        : [expected];
    const batches = verifyBrowserBatches(attempt, files, shard, planned);
    const collected = batches.filter((batch) => batch.group === 'browser');
    if (
      collected.length !== 1 ||
      collected[0].shard !== shard ||
      JSON.stringify(collected[0].expected) !== JSON.stringify(expected)
    )
      throw Error('Unexpected standalone browser assignment: ' + shard);
    for (const path of batchesForShard(
      'tenant-workbench-browser',
      shard,
      attempt,
      files,
    )) {
      const batch = files[path + 'batch.json'];
      const report = files[path + 'vitest.json'];
      const prefix = batch.root + '/';
      if (
        typeof batch.root !== 'string' ||
        !batch.root.startsWith('/') ||
        report?.success !== true ||
        !Array.isArray(report.testResults) ||
        JSON.stringify(
          report.testResults
            .map((test) =>
              typeof test?.name === 'string' && test.name.startsWith(prefix)
                ? test.name.slice(prefix.length)
                : null,
            )
            .sort(),
        ) !== JSON.stringify(batch.expected)
      )
        throw Error('Mismatched standalone Vitest files: ' + path);
    }
  }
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
    writeFileSync(
      join(root, 'shard-manifest.json'),
      JSON.stringify({ head, batches }) + '\n',
      { flag: 'wx' },
    );
  } else {
    const files = Object.fromEntries(
      paths
        .filter((path) =>
          [...batchRecords, ...shardRecords].some((name) =>
            path.endsWith('/' + name),
          ),
        )
        .map((path) => [
          path,
          JSON.parse(readFileSync(join(root, path), 'utf8')),
        ]),
    );
    const { problems } = inspectShardCollections(
      gate,
      Number(attempt),
      files,
      head,
    );
    if (problems.length)
      throw Error(
        'Missing or unexpected CI shard originals: ' + problems.join(', '),
      );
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
    const inventory = JSON.parse(
      readFileSync(join(root, 'inventory.json'), 'utf8'),
    );
    if (inventory.head !== head)
      throw Error('Mismatched test inventory source');
    if (gate === 'validate') {
      verifyValidationPartitions(Number(attempt), files, inventory.files);
    } else {
      if (gate === 'tenant-workbench-browser') {
        verifyLayoutPartitions(Number(attempt), files);
        verifyMixedPartitions(Number(attempt), files, inventory.mixed);
        verifyStandalonePartitions(Number(attempt), files, inventory);
      }
      verifyDatabasePartitions(gate, Number(attempt), files, inventory);
    }
  }
}
