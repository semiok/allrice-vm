#!/usr/bin/env node
// Run the built collector under the Shared Dev deploy lock, with both services
// drained and stopped. --source-root is the sealed release that owns the disks.
//   deploy-lock run native-retention-capture -- with-env worker <candidate-node> \
//     <candidate-root>/scripts/dev-release/capture-native-retention.mjs \
//     --source-root=/absolute/prior-release --source-sha=<full SHA> \
//     --expected-artifact=sha256:<candidate-digest> --output-parent=/absolute/private-evidence-directory
// The printed path and digest are the pair for independent approval. Repeat
// collection in the same parent to create another capture without replacing one.
import { execFileSync } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const options = new Map();
for (const argument of process.argv.slice(2)) {
  const match =
    /^--(source-root|source-sha|expected-artifact|output-parent)=(.+)$/.exec(
      argument,
    );
  if (!match || options.has(match[1])) throw Error('NATIVE_RETENTION_ARGUMENT');
  options.set(match[1], match[2]);
}
if (
  options.size !== 4 ||
  !/^[a-f0-9]{40}$/.test(options.get('source-sha')) ||
  !/^sha256:[a-f0-9]{64}$/.test(options.get('expected-artifact'))
)
  throw Error('NATIVE_RETENTION_ARGUMENT');

async function assertStoppedDev() {
  if (process.platform !== 'darwin')
    throw Error('NATIVE_RETENTION_STOP_REQUIRED');
  const lock = await lstat(
    join(await realpath(homedir()), 'allrice40-dev/.local/deploy.lock'),
  );
  const fd = fstatSync(9);
  if (
    !lock.isFile() ||
    !fd.isFile() ||
    fd.dev !== lock.dev ||
    fd.ino !== lock.ino
  )
    throw Error('NATIVE_RETENTION_STOP_REQUIRED');
  execFileSync(
    '/usr/bin/python3',
    ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'],
    { stdio: ['ignore', 'ignore', 'pipe', 9] },
  );
  for (const role of ['web', 'worker']) {
    let absent = false;
    try {
      execFileSync(
        '/bin/launchctl',
        ['print', `gui/${process.getuid()}/ai.bplabs.allrice40-dev-${role}`],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      absent = error.status === 113;
    }
    if (!absent) throw Error('NATIVE_RETENTION_STOP_REQUIRED');
  }
}

const sourceRoot = options.get('source-root');
const parent = options.get('output-parent');
if (
  ![sourceRoot, parent].every(isAbsolute) ||
  (await realpath(sourceRoot)) !== sourceRoot ||
  (await realpath(parent)) !== parent
)
  throw Error('NATIVE_RETENTION_PATH');
const directory = await lstat(parent);
if (
  !directory.isDirectory() ||
  directory.uid !== process.getuid() ||
  (directory.mode & 0o077) !== 0
)
  throw Error('NATIVE_RETENTION_PATH');

await assertStoppedDev();
const { installedGeneration: generation } = JSON.parse(
  await readFile(join(sourceRoot, 'apps/worker/dsh/distribution.json'), 'utf8'),
);
const path = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_MANIFEST;
const sha256 = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_SHA256;
if (Boolean(path) !== Boolean(sha256))
  throw Error('NATIVE_RETENTION_CAPTURE_PAIR');

const { captureNativeRetention } =
  await import('../../apps/worker/dist/harness/dsh-native-release-check.js');
const { closeDatabase } = await import('../../packages/database/dist/index.js');
// The reader uses the candidate's installed DSH journal implementation.
const { installDshNativeArtifact } =
  await import('../../apps/worker/dist/harness/dsh-native-artifact.js');
const root = await realpath(new URL('../../', import.meta.url));
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
if (git('status', '--porcelain=v1', '--untracked-files=normal'))
  throw Error('NATIVE_RETENTION_SOURCE');
const output = await mkdtemp(join(parent, 'native-retention-'));
try {
  await installDshNativeArtifact({
    root,
    sourceSha: git('rev-parse', 'HEAD'),
    sourceTree: git('rev-parse', 'HEAD^{tree}'),
    expectedId: options.get('expected-artifact'),
  });
  const result = await captureNativeRetention({
    source: { root: sourceRoot, sourceSha: options.get('source-sha') },
    generation,
    output,
    prior: path ? { path, sha256 } : null,
  });
  await assertStoppedDev();
  console.log(
    JSON.stringify({ ...result, generation, databaseWritten: false }),
  );
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
} finally {
  await closeDatabase();
}
