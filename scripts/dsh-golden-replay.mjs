import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  open,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { distributionFacts } from './dsh-distribution-facts.mjs';
import {
  evaluateReplay,
  readReplayContract,
  selectedTestPattern,
} from './dsh-golden-replay-contract.mjs';

const root = await realpath(resolve(import.meta.dirname, '..'));
const directory = join(root, '.local/dsh-golden-replay');
await mkdir(directory, { recursive: true });
const out = await mkdtemp(join(directory, 'run-'));
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const dsh = join(root, 'apps/worker/dsh');
const compatibilityBytes = await readFile(join(dsh, 'compatibility.json'));
const compatibility = JSON.parse(compatibilityBytes);
const distributionBytes = await readFile(join(dsh, 'distribution.json'));
const { installed, candidate } = distributionFacts(
  JSON.parse(distributionBytes),
);
const contract = await readReplayContract(root, compatibility);
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const [sha, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
const clean = !git('status', '--porcelain');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function run(name, args) {
  const path = join(out, `${name}.log`);
  const log = await open(path, 'wx');
  try {
    const result = await new Promise((done) => {
      const command = spawn('pnpm', args, {
        cwd: root,
        stdio: ['ignore', log.fd, log.fd],
      });
      command.once('error', (error) => done({ error: error.code }));
      command.once('close', (exitCode, signal) => done({ exitCode, signal }));
    });
    return { ...result, log: relative(root, path) };
  } finally {
    await log.close();
  }
}

async function replay(name, checks, selected) {
  const path = join(out, `${name}.vitest.json`);
  const files = [...new Set(checks.map(({ testFile }) => testFile))];
  const result = await run(name, [
    'exec',
    'vitest',
    'run',
    '--maxWorkers=1',
    '--reporter=json',
    `--outputFile=${path}`,
    ...(selected ? ['--testNamePattern', selectedTestPattern(checks)] : []),
    ...files,
  ]);
  const output = await json(path).catch(() => null);
  const report = Array.isArray(output?.testResults) ? output : null;
  return {
    summary: {
      ...result,
      report: report ? relative(root, path) : null,
      passed: report?.numPassedTests ?? 0,
      failed: report?.numFailedTests ?? 0,
      skipped: report?.numPendingTests ?? 0,
      todo: report?.numTodoTests ?? 0,
      ok:
        result.exitCode === 0 &&
        report?.success === true &&
        report.numPassedTests > 0 &&
        files.every((file) =>
          report.testResults.some(
            (suite) =>
              suite.name === join(root, file) &&
              suite.status === 'passed' &&
              suite.assertionResults.some((test) => test.status === 'passed'),
          ),
        ) &&
        (selected ||
          (report.numTodoTests === 0 && report.numPendingTests === 0)),
    },
    report,
  };
}

const batches = {};
const reports = [];
const distribution = await run('distribution', ['dsh:verify']);
if (distribution.exitCode === 0) {
  const selections = [
    [
      'frozen-and-native',
      contract.checks.filter((check) => !check.run && !check.requiresPostgres),
      false,
    ],
    [
      'domain-projections',
      contract.checks.filter((check) => check.run && !check.requiresPostgres),
      true,
    ],
    [
      'postgres-selected',
      contract.checks.filter((check) => check.run && check.requiresPostgres),
      true,
    ],
    // Calendar receipt tests advance one shared SQL fixture across the suite.
    [
      'postgres-sequential',
      contract.checks.filter((check) => !check.run && check.requiresPostgres),
      false,
    ],
  ];
  for (const [name, checks, selected] of selections) {
    if (!checks.length) continue;
    if (
      checks[0].requiresPostgres &&
      (process.env.ALLRICE_RUN_DB_INTEGRATION !== '1' ||
        !process.env.ALLRICE_TEST_DATABASE_URL)
    ) {
      batches[name] = {
        ok: false,
        reason: 'ISOLATED_POSTGRES_FIXTURE_REQUIRED',
      };
      continue;
    }
    const { summary, report } = await replay(name, checks, selected);
    batches[name] = summary;
    if (report) reports.push(report);
  }
}
const results = evaluateReplay(root, contract, reports);
const sourceUnchanged =
  git('rev-parse', 'HEAD', 'HEAD^{tree}') === [sha, tree].join('\n') &&
  !git('status', '--porcelain');
const status =
  distribution.exitCode === 0 &&
  clean &&
  sourceUnchanged &&
  results.complete &&
  Object.values(results.zeroLoss).every((count) => count === 0) &&
  Object.values(batches).every(({ ok }) => ok)
    ? 'pass'
    : 'blocked';
const reportPath = join(out, 'report.json');
const summary = {
  schemaVersion: contract.schemaVersion,
  status,
  scope: 'isolated-fixtures',
  source: {
    sha,
    tree,
    clean,
    unchanged: sourceUnchanged,
    distributionSha256: digest(distributionBytes),
    compatibilitySha256: digest(compatibilityBytes),
  },
  runtimeGeneration: installed.generation,
  candidateGeneration: candidate?.generation ?? null,
  version: installed.version,
  sessionFormat: compatibility.sessionFormat,
  distribution,
  batches,
  ...results,
  report: relative(root, reportPath),
};
await writeFile(reportPath, JSON.stringify(summary, null, 2) + '\n', {
  flag: 'wx',
});
console.log(JSON.stringify(summary));
if (status !== 'pass') process.exitCode = 1;
