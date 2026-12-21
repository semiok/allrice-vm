#!/usr/bin/env node
// Run with the candidate deployment environment before stopping the old Worker
// and again after both services exit. Rollback runs the target's copy. The path and the
// arguments are fixed: installed release tools call this file by path.
//
// MET-221: contexts bind to the DSH generation and the journal contract, not to
// an artifact ID. This read-only wrapper remeasures the candidate primary,
// checks its launch, then runs checkNativeReleaseCandidate (generation,
// journal contract, storage roots, control history; tested in the Worker).
import { createHash } from 'node:crypto';
import { constants, fstatSync } from 'node:fs';
import {
  lstat,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const values = process.argv.slice(2);
const options = new Map();
for (const value of values) {
  const match = /^--([a-z-]+)=(.+)$/.exec(value);
  if (!match || options.has(match[1])) throw Error('NATIVE_RETENTION_ARGUMENT');
  options.set(match[1], match[2]);
}
const resign = options.get('resign');
const noWriteRestore = options.get('allow-no-write-restore');
const liveRetention = options.get('live-retention') === 'yes';
const allowed = [
  'root',
  'release-sha',
  ...(resign ? ['resign'] : []),
  ...(liveRetention && !resign ? ['live-retention'] : []),
  ...(noWriteRestore === 'yes' && resign === 'rollback'
    ? ['allow-no-write-restore']
    : []),
  ...(resign === 'plan'
    ? ['previous-generation', 'previous-root', 'previous-sha']
    : []),
];
if (
  options.size !== allowed.length ||
  allowed.some((key) => !options.has(key)) ||
  (resign &&
    !['plan', 'apply', 'inspect-rollback', 'rollback'].includes(resign))
)
  throw Error('NATIVE_RETENTION_ARGUMENT');
const root = await realpath(options.get('root'));
const sha = options.get('release-sha');
if (
  !/^[a-f0-9]{40}$/.test(sha) ||
  (resign === 'plan' && !/^[a-f0-9]{40}$/.test(options.get('previous-sha')))
)
  throw Error('NATIVE_RETENTION_SOURCE');
const phase = process.env.ALLRICE_NATIVE_RETENTION_PHASE || 'pre-stop';
if (
  (phase !== 'pre-stop' && phase !== 'stopped') ||
  (resign && phase !== (resign === 'plan' ? 'pre-stop' : 'stopped'))
)
  throw Error('NATIVE_RETENTION_PHASE');

async function readStoppedTransaction() {
  if (process.platform !== 'darwin')
    throw Error('NATIVE_RETENTION_STOP_REQUIRED');
  const home = await realpath(homedir());
  const lock = join(home, 'allrice40-dev/.local/deploy.lock');
  const transaction = join(
    home,
    'allrice40-dev/qa/deploy-inflight/person-vm-resign.json',
  );
  const [lockStat, stat] = await Promise.all([lstat(lock), lstat(transaction)]);
  const fd = fstatSync(9);
  if (
    !fd.isFile() ||
    fd.dev !== lockStat.dev ||
    fd.ino !== lockStat.ino ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o7777) !== 0o600 ||
    stat.size > 8192 ||
    (await realpath(transaction)) !== transaction
  )
    throw Error('NATIVE_RETENTION_RESIGN_OWNER');
  // The same open description holds deploy-dev's kernel lock through child exit.
  execFileSync(
    '/usr/bin/python3',
    ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'],
    { stdio: ['ignore', 'ignore', 'pipe', 9] },
  );
  for (const role of ['web', 'worker']) {
    const label = 'ai.bplabs.allrice40-dev-' + role;
    let absent = false;
    try {
      execFileSync(
        '/bin/launchctl',
        ['print', `gui/${process.getuid()}/${label}`],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      absent = error.status === 113;
    }
    if (!absent) throw Error('NATIVE_RETENTION_STOP_REQUIRED');
  }
  const record = JSON.parse(await readFile(transaction, 'utf8'));
  if (
    record.root !== root ||
    record.sha !== sha ||
    !/^[a-f0-9]{40}$/.test(record.previousSha) ||
    !record.previousRoot?.startsWith('/') ||
    record.previousRoot !== (await realpath(record.previousRoot)) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      record.operationId,
    )
  )
    throw Error('NATIVE_RETENTION_RESIGN_OWNER');
  if (record.state === 'committed') {
    if (
      !['inspect-rollback', 'rollback'].includes(resign) ||
      !Object.hasOwn(record, 'capture') ||
      (record.capture !== null &&
        (!record.capture?.path?.startsWith('/') ||
          !/^sha256:[a-f0-9]{64}$/.test(record.capture?.sha256)))
    )
      throw Error('NATIVE_RETENTION_RESIGN_OWNER');
  } else if (record.state !== undefined) {
    throw Error('NATIVE_RETENTION_RESIGN_OWNER');
  }
  return { ...record, directory: dirname(transaction) };
}

async function readWritingCheckpoint(transaction) {
  const file = await open(
    join(transaction.directory, 'person-vm-resign-writing'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return false;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size !== 37 ||
      (await file.readFile('utf8')) !== transaction.operationId + '\n'
    )
      throw Error('NATIVE_RETENTION_RESIGN_OWNER');
    return true;
  } finally {
    await file.close();
  }
}

async function authorizeResignWrites(transaction) {
  if (!(await readWritingCheckpoint(transaction))) {
    const target = join(transaction.directory, 'person-vm-resign-writing');
    const staging = target + '.tmp';
    // A failed or killed prepare can leave only this private staging file.
    await rm(staging, { force: true });
    const file = await open(staging, 'wx', 0o600);
    try {
      await file.writeFile(transaction.operationId + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staging, target);
  }
  const dir = await open(transaction.directory, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

const digest = (bytes) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');
function configuredCapture() {
  const path = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_MANIFEST;
  const sha256 = process.env.ALLRICE_DSH_D_ENTRY_RETENTION_SHA256;
  return path && sha256 ? { path, sha256 } : null;
}

async function publishRestoredCapture(restored, operationId, capture) {
  if (!restored.length) return null;
  if (!capture || (await realpath(capture.path)) !== capture.path)
    throw Error('NATIVE_RETENTION_RESIGN_CAPTURE');
  const bytes = await readFile(capture.path);
  if (digest(bytes) !== capture.sha256)
    throw Error('NATIVE_RETENTION_RESIGN_CAPTURE');
  const manifest = JSON.parse(bytes);
  for (const proof of restored) {
    const prior = manifest.vms.find((vm) => vm.vmId === proof.vmId);
    if (
      !prior ||
      proof.referenceDigest !== prior.referenceDigest ||
      proof.sourceImage.inode !== prior.sourceImage.inode
    )
      throw Error('NATIVE_RETENTION_RESIGN_CAPTURE');
    prior.sourceImage = proof.sourceImage;
  }
  // The old verifier can read the original journal exports and birth evidence
  // under the same parent. Only the observed backing-file stat changed.
  const path = join(
    dirname(capture.path),
    '.resign-rollback-' + operationId + '.json',
  );
  const temporary = path + '.tmp';
  const updated = Buffer.from(JSON.stringify(manifest));
  await rm(temporary, { force: true });
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(updated);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return { path, sha256: digest(updated) };
}
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
if (
  git('rev-parse', 'HEAD') !== sha ||
  git('status', '--porcelain=v1', '--untracked-files=normal')
)
  throw Error('NATIVE_RETENTION_SOURCE');
const transaction =
  resign && resign !== 'plan' ? await readStoppedTransaction() : null;
const committedRollback = transaction?.state === 'committed';
const capture = committedRollback ? transaction.capture : configuredCapture();
if (committedRollback) {
  if (capture) {
    process.env.ALLRICE_DSH_D_ENTRY_RETENTION_MANIFEST = capture.path;
    process.env.ALLRICE_DSH_D_ENTRY_RETENTION_SHA256 = capture.sha256;
  } else {
    delete process.env.ALLRICE_DSH_D_ENTRY_RETENTION_MANIFEST;
    delete process.env.ALLRICE_DSH_D_ENTRY_RETENTION_SHA256;
  }
}
const moduleAt = (path) => import(pathToFileURL(root + path));
const { installDshNativeArtifact, checkedDshNativeLaunch } = await moduleAt(
  '/apps/worker/dist/harness/dsh-native-artifact.js',
);
const { configuredDshNativeLaunch } = await moduleAt(
  '/apps/worker/dist/harness/dsh/runtime-pool.js',
);
const {
  checkNativeReleaseCandidate,
  planPersonVmReleaseResign,
  applyPersonVmReleaseResign,
  inspectPersonVmReleaseRollback,
  rollbackPersonVmReleaseResign,
} = await moduleAt('/apps/worker/dist/harness/dsh-native-release-check.js');
const db = await moduleAt('/packages/database/dist/index.js');
try {
  const release = {
    root,
    sourceSha: sha,
    sourceTree: git('rev-parse', 'HEAD^{tree}'),
  };
  const managed = {
    release,
    operationId: transaction?.operationId,
    previousGeneration:
      transaction?.previousGeneration ?? options.get('previous-generation'),
    previous: {
      root: transaction?.previousRoot ?? options.get('previous-root'),
      sourceSha: transaction?.previousSha ?? options.get('previous-sha'),
    },
  };
  if (resign === 'rollback' || resign === 'inspect-rollback') {
    const state = await readFile(join(transaction.directory, 'state'), 'utf8');
    if (
      committedRollback &&
      resign === 'rollback' &&
      state !== 'rollback-writing\n' + sha + '\n'
    )
      throw Error('NATIVE_RETENTION_RESIGN_OWNER');
    const committedPrimary = committedRollback
      ? await installDshNativeArtifact({
          ...release,
          expectedId: transaction.artifactId,
        })
      : undefined;
    const writesAuthorized = await readWritingCheckpoint(transaction);
    if (
      resign === 'inspect-rollback' &&
      !committedRollback &&
      !writesAuthorized
    )
      throw Error('NATIVE_RETENTION_RESIGN_OWNER');
    const rollbackReadOnly =
      !writesAuthorized &&
      noWriteRestore === 'yes' &&
      ['stopping', 'snapshot', 'resigning'].some(
        (phase) => state === phase + '\n' + transaction.previousSha + '\n',
      );
    const reverse =
      resign === 'inspect-rollback'
        ? inspectPersonVmReleaseRollback
        : rollbackPersonVmReleaseResign;
    const restored = await reverse({
      ...managed,
      committedPrimary,
      rollbackReadOnly,
    });
    console.log(
      JSON.stringify({
        phase,
        ...(resign === 'inspect-rollback'
          ? { inspected: true }
          : { rolledBack: true }),
        writesAuthorized,
        rollbackReadOnly,
        releaseSha: sha,
        operationId: managed.operationId,
        restoredVmCount: restored.length,
        capture: await publishRestoredCapture(
          restored,
          managed.operationId,
          capture,
        ),
        databaseWritten: false,
      }),
    );
  } else {
    const primary = await installDshNativeArtifact({
      ...release,
      expectedId: process.env.ALLRICE_DSH_NATIVE_ARTIFACT_ID ?? '',
    });
    checkedDshNativeLaunch(configuredDshNativeLaunch());
    if (transaction && transaction.artifactId !== primary.artifactId)
      throw Error('NATIVE_RETENTION_RESIGN_ARTIFACT');
    let checked;
    if (resign === 'plan')
      checked = await planPersonVmReleaseResign(primary, managed);
    else if (resign === 'apply') {
      const output =
        capture &&
        (await mkdtemp(join(dirname(capture.path), 'resigned-retention-')));
      try {
        checked = await applyPersonVmReleaseResign(primary, {
          ...managed,
          onPrepared: () => authorizeResignWrites(transaction),
          ...(output && { publish: { output, approved: capture } }),
        });
      } catch (error) {
        if (output) await rm(output, { recursive: true, force: true });
        throw error;
      }
    } else
      checked = await checkNativeReleaseCandidate(primary, {
        phase,
        release,
        liveRetention,
      });
    console.log(
      JSON.stringify({
        verified: resign !== 'plan',
        ...(resign === 'plan' && { eligibleForManagedStop: true }),
        ...(transaction && {
          operationId: managed.operationId,
          approvedCapture: capture,
        }),
        phase,
        releaseSha: sha,
        primary,
        ...checked,
        releaseAdmission: 'disabled',
        databaseWritten: false,
      }),
    );
  }
} finally {
  await db.closeDatabase();
}
