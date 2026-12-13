import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { qualityRegressionScenarios } from '../packages/database/src/platform-quality-scenarios.js';
import { inventory } from './ci-integration-tests.mjs';
import {
  integrationShards,
  shardArtifact,
  shardsForGate,
  currentBrowserPartitionStep,
} from './ci-shard-evidence.mjs';
import {
  standaloneShard,
  standaloneShards,
  validationShard,
} from './ci-test-partitions.mjs';
import { gates, summarize } from './nightly-ci-summary.mjs';

const sha = 'a'.repeat(40);
const source = {
  checkoutSha: sha,
  checkoutTree: 'b'.repeat(40),
  workflowBlob: 'c'.repeat(40),
  materialDigest: 'sha256:' + 'd'.repeat(64),
  rootLockChecksum: 'sha256:' + 'e'.repeat(64),
  dependencyConfigurationDigest: 'sha256:' + 'f'.repeat(64),
};
const repository = 'semiok/allrice-vm';
const repositoryId = 1469490636;
function fixture() {
  const trigger = {
    id: 42,
    head_sha: sha,
    run_attempt: 1,
    html_url: 'https://github.com/semiok/allrice-vm/actions/runs/42',
    event: 'schedule',
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    head_repository: { full_name: repository, id: repositoryId },
  };
  const run = {
    ...trigger,
    repository: { full_name: repository, id: repositoryId },
    name: 'CI',
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = gates.map((gate, i) => ({
    name: String(gate),
    id: i,
    run_id: 42,
    run_attempt: 1,
    head_sha: sha,
    conclusion: 'success',
    html_url: `${trigger.html_url}/job/${i}`,
    steps: [] as {
      name: string;
      number: number;
      conclusion: string;
      completed_at: string;
      started_at?: string;
    }[],
  }));
  const originals = gates.flatMap((gate, i) => {
    const receipt = {
      name: `repository-ci-${gate}-1`,
      id: i,
      digest: 'sha256:fixture',
      files: {
        'receipt.json': {
          version: 1,
          scope: 'allrice.repository-nightly-ci.v1',
          repository,
          repositoryId,
          workflowRunId: 42,
          runAttempt: 1,
          job: gate,
          event: 'schedule',
          workflowPath: '.github/workflows/ci.yml',
          ...source,
        },
      },
    };
    return gate === 'compose-smoke'
      ? [receipt]
      : [
          receipt,
          {
            name: `integration-collection-${gate}-1`,
            id: i + 10,
            digest: 'sha256:fixture',
            files: {
              'explicit-123/batch.json': { head: sha },
              'explicit-123/receipt.json': {
                head: sha,
                complete: true,
                exitCode: 0,
              },
              'explicit-123/batch.json.instances.json': {
                complete: true,
                errors: [],
              },
              'explicit-123/vitest.json': {
                success: true,
                testResults: [
                  {
                    name: 'test.ts',
                    assertionResults: [
                      { fullName: 'suite case', status: 'passed' },
                    ],
                  },
                ],
              },
            },
          },
        ];
  });
  return { repository, trigger, run, jobs, originals };
}

it('reports success only for the original four successful jobs and complete exact-head evidence', () => {
  expect(summarize(fixture())).toMatchObject({
    status: 'success',
    evidenceComplete: true,
    runId: 42,
    runAttempt: 1,
    headSha: sha,
    failedTests: [],
    firstFailureUrl: null,
  });
});

it('requires separately archived evidence from every exact-head shard', () => {
  const data = fixture();
  data.jobs.push({ ...data.jobs[0]!, name: 'pr-scope', id: 99 });
  for (const name of ['ci-build-inputs', 'ci-test-plan', 'validate / static']) {
    data.jobs.push({ ...data.jobs[0]!, name, id: 100 + data.jobs.length });
  }
  for (const [gate, shards] of Object.entries(integrationShards)) {
    {
      data.jobs
        .find((job) => job.name === gate)!
        .steps.push({
          name: {
            validate: 'Verify complete validate partitions',
            'tenant-workbench-browser': currentBrowserPartitionStep,
            'developer-bootstrap': 'Verify complete bootstrap partitions',
          }[gate]!,
          number: 1,
          conclusion: 'success',
          completed_at: '2026-11-30T10:01:00Z',
        });
    }
    const collection = data.originals.find(
      (original) => original.name === `integration-collection-${gate}-1`,
    )!;
    const files = Object.entries(collection.files);
    for (const [path] of files) Reflect.deleteProperty(collection.files, path);
    for (const shard of shards) {
      data.jobs.push({
        ...data.jobs[0]!,
        id: 100 + data.jobs.length,
        name: gate + ' / ' + shard,
      });
      if (shard === 'companions') continue;
      const artifact = shardArtifact(gate, shard, 1);
      Object.assign(
        collection.files,
        {
          [artifact + '/shard-before.json']: source,
          [artifact + '/shard-source.json']: source,
          [artifact + '/shard-manifest.json']: {
            head: sha,
            batches: ['explicit-123'],
          },
        },
        Object.fromEntries(
          files.map(([path, value]) => [
            shardArtifact(gate, shard, 1) + '/' + path,
            value,
          ]),
        ),
      );
    }
    if (gate === 'tenant-workbench-browser') {
      const plan = {
        head: sha,
        additions: {
          browser: [
            'apps/web/app/chatflow/brand-media.browser.test.ts',
            'apps/web/app/chatflow/field-focus.browser.test.ts',
          ],
        },
        standalone: [
          ['carrier.test.ts'],
          ['credentials.test.ts'],
          ['history.test.ts'],
        ],
      };
      Object.assign(collection.files, { 'inventory.json': plan });
      expect(summarize(data).evidenceProblems).toContain(
        `${gate}: Incomplete standalone-a browser batches`,
      );
      for (const shard of standaloneShards) {
        const artifact = shardArtifact(gate, shard, 1);
        const automatic = plan.additions.browser.filter(
          (file) => standaloneShard(file) === shard,
        );
        const expected =
          shard === 'standalone-a'
            ? [automatic, ...plan.standalone]
            : [automatic];
        Object.assign(collection.files, {
          [artifact + '/shard-manifest.json']: {
            head: sha,
            batches: expected.map((_, index) => `explicit-${123 + index}`),
          },
        });
        expected.forEach((paths, index) => {
          const prefix = artifact + `/explicit-${123 + index}/`;
          Object.assign(
            collection.files,
            Object.fromEntries(
              files.map(([path, value]) => [
                prefix + path.split('/').at(-1),
                value,
              ]),
            ),
            {
              [prefix + 'batch.json']: {
                head: sha,
                expected: paths,
                root: '/checkout',
                partial: false,
                shard,
                group: index === 0 ? 'browser' : null,
              },
              [prefix + 'vitest.json']: {
                success: true,
                testResults: paths.map((path) => ({
                  name: '/checkout/' + path,
                  assertionResults: [
                    { fullName: 'suite case', status: 'passed' },
                  ],
                })),
              },
            },
          );
        });
      }
      expect(summarize(data)).toMatchObject({
        status: 'failure',
        evidenceComplete: false,
        evidenceProblems: expect.arrayContaining([
          'ci-shard-tenant-workbench-browser-companions-1/shard-manifest.json: original test batches missing',
        ]),
      });
      Object.assign(
        collection.files,
        {
          'ci-shard-tenant-workbench-browser-companions-1/shard-before.json':
            source,
          'ci-shard-tenant-workbench-browser-companions-1/shard-source.json':
            source,
          'ci-shard-tenant-workbench-browser-companions-1/shard-manifest.json':
            {
              head: sha,
              batches: ['explicit-123', 'explicit-456'],
            },
        },
        Object.fromEntries(
          files.map(([path, value]) => [
            shardArtifact(gate, 'companions', 1) + '/' + path,
            value,
          ]),
        ),
      );
      expect(summarize(data)).toMatchObject({
        status: 'failure',
        evidenceComplete: false,
        evidenceProblems: expect.arrayContaining([
          'ci-shard-tenant-workbench-browser-companions-1/explicit-456/vitest.json: original test batches missing',
        ]),
      });
      Object.assign(collection.files, {
        'ci-shard-tenant-workbench-browser-companions-1/shard-manifest.json': {
          head: sha,
          batches: ['explicit-123'],
        },
      });
    }
  }
  expect(summarize(data)).toMatchObject({
    status: 'success',
    evidenceComplete: true,
  });
  const completeJobs = data.jobs;
  for (const name of ['ci-build-inputs', 'ci-test-plan', 'validate / static']) {
    data.jobs = completeJobs.filter((job) => job.name !== name);
    expect(summarize(data).evidenceProblems).toContain(
      `${name}: missing or unsuccessful original job`,
    );
  }
  data.jobs = completeJobs;

  const gate = 'developer-bootstrap';
  const collection = data.originals.find(
    (original) => original.name === `integration-collection-${gate}-1`,
  )!;
  const artifact = shardArtifact(gate, 'setup', 1);
  const unknown = shardArtifact(gate, 'unknown', 1);
  for (const path of [
    `${artifact}/explicit-extra/vitest.json`,
    `${unknown}/shard-manifest.json`,
  ]) {
    Object.assign(collection.files, { [path]: { success: false } });
    expect(summarize(data)).toMatchObject({
      status: 'failure',
      evidenceProblems: expect.arrayContaining([
        `${path} (unlisted): original test batches missing`,
      ]),
    });
    Reflect.deleteProperty(collection.files, path);
  }
  Object.assign(collection.files, {
    [`${unknown}/explicit-extra/batch.json`]: { head: sha },
    [`${unknown}/explicit-extra/receipt.json`]: { head: sha },
    [`${unknown}/explicit-extra/vitest.json`]: {
      success: false,
      testResults: [
        {
          name: 'unlisted.test.ts',
          assertionResults: [
            { fullName: 'unlisted failure', status: 'failed' },
          ],
        },
      ],
    },
  });
  expect(summarize(data)).toMatchObject({
    status: 'failure',
    failureKind: 'evidence',
    failedTests: [],
  });
  for (const path of Object.keys(collection.files))
    if (path.startsWith(unknown + '/'))
      Reflect.deleteProperty(collection.files, path);
  for (const rootLockChecksum of ['sha256:' + '9'.repeat(64), undefined]) {
    const mismatched = { ...source, rootLockChecksum };
    Object.assign(collection.files, {
      [artifact + '/shard-before.json']: mismatched,
      [artifact + '/shard-source.json']: mismatched,
    });
    expect(summarize(data)).toMatchObject({
      status: 'failure',
      evidenceProblems: expect.arrayContaining([
        `${gate} / setup: missing or mismatched original shard source`,
      ]),
    });
  }
  Object.assign(collection.files, {
    [artifact + '/shard-before.json']: source,
    [artifact + '/shard-source.json']: source,
  });
  data.originals = data.originals.filter(
    (original) => original.name !== `repository-ci-${gate}-1`,
  );
  data.jobs.find((job) => job.name === `${gate} / setup`)!.conclusion =
    'failure';
  expect(summarize(data).evidenceProblems).toEqual([
    `${gate}: original complete gate receipt missing or mismatched`,
    `${gate} / setup: missing or unsuccessful original shard job`,
  ]);
  const differentSource = {
    ...source,
    materialDigest: source.rootLockChecksum,
  };
  Object.assign(collection.files, {
    [artifact + '/shard-before.json']: differentSource,
    [artifact + '/shard-source.json']: differentSource,
  });
  expect(summarize(data).evidenceProblems).toContain(
    `${gate}: original shard sources disagree`,
  );
});

it('rejects an original attempt from the old repository ID', () => {
  const data = fixture();
  data.run.repository.id = 1323769790;
  expect(summarize(data)).toMatchObject({
    status: 'failure',
    evidenceComplete: false,
  });
});

it('keeps the first failure link and takes failed names from original Vitest assertions', () => {
  const data = fixture();
  data.run.conclusion = 'failure';
  data.jobs[0].conclusion = 'failure';
  data.jobs[0].steps.push({
    name: 'Run tests',
    number: 5,
    conclusion: 'failure',
    completed_at: '2026-11-21T01:00:00Z',
  });
  data.jobs[1].steps.push({
    name: 'Later failure',
    number: 9,
    conclusion: 'failure',
    completed_at: '2026-11-21T01:01:00Z',
  });
  const collection = data.originals.find(
    (item) => item.name === 'integration-collection-validate-1',
  )!;
  Object.assign(collection.files['explicit-123/vitest.json'], {
    success: false,
    testResults: [
      {
        name: 'test.ts',
        assertionResults: [{ fullName: '真实失败名称', status: 'failed' }],
      },
    ],
  });
  expect(summarize(data)).toMatchObject({
    status: 'failure',
    evidenceComplete: false,
    failureKind: 'tests',
    firstFailureUrl: `${data.jobs[0].html_url}#step:5:1`,
    failedTests: [{ gate: 'validate', file: 'test.ts', name: '真实失败名称' }],
  });
});

it.each(['cancelled', 'timed_out', 'failure'])(
  'does not turn %s without structured names green',
  (conclusion) => {
    const data = fixture();
    data.run.conclusion = conclusion;
    data.jobs[0].conclusion = conclusion;
    data.jobs[0].steps.push({
      name: 'Install or unstructured test command',
      number: 3,
      conclusion,
      completed_at: '2026-11-21T01:00:00Z',
    });
    data.originals = data.originals.filter(
      (item) => !item.name.includes('validate'),
    );
    expect(summarize(data)).toMatchObject({
      status: 'failure',
      evidenceComplete: false,
      failureKind: conclusion === 'cancelled' ? 'cancelled' : 'steps',
      failedTests: [],
      firstFailureUrl: `${data.jobs[0].html_url}#step:3:1`,
    });
  },
);

it.each([
  'artifact',
  'job',
  'receipt',
  'batch',
  'report',
  'instances',
  'missing-name',
  'malformed',
])(
  'rejects missing or stale %s evidence even when the run API says success',
  (kind) => {
    const data = fixture();
    if (kind === 'artifact') data.originals.pop();
    if (kind === 'job') data.jobs[0].run_attempt = 2;
    if (kind === 'receipt')
      Object.assign(data.originals[0].files['receipt.json'], {
        workflowRunId: 99,
      });
    const collection = data.originals.find(
      (item) => item.name === 'integration-collection-validate-1',
    )!;
    if (kind === 'batch')
      Object.assign(collection.files['explicit-123/batch.json'], {
        head: 'c'.repeat(40),
      });
    if (kind === 'report') delete collection.files['explicit-123/vitest.json'];
    if (kind === 'instances')
      delete collection.files['explicit-123/batch.json.instances.json'];
    if (kind === 'missing-name')
      Object.assign(collection.files['explicit-123/vitest.json'], {
        testResults: [
          { name: 'test.ts', assertionResults: [{ status: 'failed' }] },
        ],
      });
    if (kind === 'malformed')
      Object.assign(collection.files['explicit-123/vitest.json'], {
        testResults: [null],
      });
    expect(summarize(data)).toMatchObject({
      status: 'failure',
      evidenceComplete: false,
    });
  },
);

it('keeps attempt 1 separate when a later manual attempt triggers the summary', () => {
  const data = fixture();
  data.trigger.run_attempt = 2;
  data.run.conclusion = 'failure';
  expect(summarize(data)).toMatchObject({
    status: 'failure',
    runAttempt: 1,
    triggerAttempt: 2,
    sourceConclusion: 'failure',
  });
});

const roots: string[] = [];
const nodeStep = 'Run existing tests and retain their original evidence';
const pythonStep =
  'Unit-test the M1 monitor (standard-library Python, no services)';
const nodeLog = [
  '2026-11-21T01:00:01.250Z TAP version 13',
  '2026-11-21T01:00:02.250Z # Subtest: retains the first failure',
  '2026-11-21T01:00:03.250Z not ok 1 - retains the first failure',
  '2026-11-21T01:00:04.250Z not ok 2 - future behavior # TODO',
  '2026-11-21T01:00:08.250Z \u001b[31moriginal diagnostic\u001b[0m',
].join('\n');
const pythonLog = [
  '2026-11-21T01:00:01.250Z FAIL: test_quota_alert (test_monitor.QuotaTests.test_quota_alert)',
  '2026-11-21T01:00:02.250Z ERROR: test_probe (test_monitor.ProbeTests.test_probe)',
].join('\n');
function failStep(data: ReturnType<typeof fixture>, name: string) {
  data.run.conclusion = 'failure';
  data.jobs[0].conclusion = 'failure';
  data.jobs[0].steps.push({
    name,
    number: 9,
    conclusion: 'failure',
    started_at: '2026-11-21T01:00:00Z',
    completed_at: '2026-11-21T01:00:09Z',
  });
  data.originals = data.originals.filter(
    (item) => !item.name.includes('validate'),
  );
}
function originalLog(data: ReturnType<typeof fixture>, text: string) {
  return {
    jobId: data.jobs[0].id,
    gate: 'validate',
    runId: 42,
    runAttempt: 1,
    headSha: sha,
    text,
    evidence: `job-logs/${data.jobs[0].id}.log`,
    digest: 'sha256:' + createHash('sha256').update(text).digest('hex'),
  };
}
it.each(['node', 'python'])(
  'keeps real %s failure names and original log provenance without changing test entrypoints',
  (runner) => {
    const data = fixture();
    failStep(data, runner === 'node' ? nodeStep : pythonStep);
    const log = originalLog(data, runner === 'node' ? nodeLog : pythonLog);
    const result = summarize({ ...data, logs: [log] });
    expect(result).toMatchObject({
      status: 'failure',
      evidenceComplete: false,
      failureKind: 'tests',
      firstFailureUrl: `${data.jobs[0].html_url}#step:9:1`,
    });
    expect(result.failedTests.map((test) => test.name)).toEqual(
      runner === 'node'
        ? ['retains the first failure']
        : [
            'test_quota_alert (test_monitor.QuotaTests.test_quota_alert)',
            'test_probe (test_monitor.ProbeTests.test_probe)',
          ],
    );
    expect(
      result.failedTests.every(
        (test) =>
          test.provenance === 'job-log' &&
          test.evidence === log.evidence &&
          test.line > 0 &&
          test.url === result.firstFailureUrl,
      ),
    ).toBe(true);
    expect(result.logs[0]).toMatchObject({
      digest: log.digest,
      runAttempt: 1,
      jobId: log.jobId,
    });
    expect(result.logs[0].text).toBeUndefined();
  },
);
it('does not turn build errors or diagnostic samples into failed test names', () => {
  const data = fixture();
  failStep(data, 'Build all workspace production packages');
  const log = originalLog(
    data,
    '2026-11-21T01:00:01.250Z error TS2307: Cannot find module\n' +
      nodeLog +
      '\n' +
      pythonLog,
  );
  expect(summarize({ ...data, logs: [log] })).toMatchObject({
    status: 'failure',
    failureKind: 'steps',
    failedTests: [],
  });
});
it('ignores runner names outside the failed step time and rejects attempt-2 log substitution', () => {
  const data = fixture();
  failStep(data, nodeStep);
  const log = originalLog(
    data,
    '2026-11-21T01:02:00.250Z not ok 1 - another step',
  );
  expect(summarize({ ...data, logs: [log] }).failedTests).toEqual([]);
  Object.assign(log, { text: nodeLog, runAttempt: 2 });
  expect(summarize({ ...data, logs: [log] })).toMatchObject({
    status: 'failure',
    evidenceComplete: false,
    failedTests: [],
  });
});
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);
it.each([
  'success',
  'digest',
  'null-digest',
  'api',
  'node-log',
  'python-log',
  'build-log',
  'logs-api',
])(
  'CLI writes a machine summary from original archives or %s failure without running gates',
  (mode) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'allrice-nightly-')));
    roots.push(root);
    const data = fixture();
    const failingJob = mode.endsWith('-log') || mode === 'logs-api';
    if (failingJob)
      failStep(
        data,
        mode === 'python-log'
          ? pythonStep
          : mode === 'build-log'
            ? 'Build all workspace production packages'
            : nodeStep,
      );
    const logJobId = mode === 'build-log' ? 75 : 0;
    if (mode === 'build-log') {
      const validate = data.jobs[0];
      data.jobs.push({ ...validate, id: logJobId, name: 'ci-build-inputs' });
      validate.conclusion = 'skipped';
      validate.steps = [];
    }
    writeFileSync(
      join(root, 'job.log'),
      mode === 'python-log'
        ? pythonLog
        : mode === 'build-log'
          ? '2026-11-21T01:00:01.250Z error TS2307: Cannot find module'
          : nodeLog,
    );
    mkdirSync(join(root, 'bin'));
    const artifacts = data.originals.map((item) => {
      const content = join(root, `content-${item.id}`);
      mkdirSync(content);
      for (const [path, value] of Object.entries(item.files)) {
        mkdirSync(join(content, path, '..'), { recursive: true });
        writeFileSync(join(content, path), JSON.stringify(value));
      }
      const archive = join(root, `${item.id}.zip`);
      execFileSync('zip', ['-qr', archive, '.'], { cwd: content });
      const bytes = readFileSync(archive);
      return {
        id: item.id,
        name: item.name,
        expired: false,
        size_in_bytes: bytes.length,
        digest:
          mode === 'null-digest'
            ? null
            : mode === 'digest'
              ? 'sha256:wrong'
              : 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        workflow_run: { id: 42, repository_id: repositoryId, head_sha: sha },
      };
    });
    writeFileSync(
      join(root, 'api.json'),
      JSON.stringify({ run: data.run, jobs: data.jobs, artifacts }),
    );
    writeFileSync(
      join(root, 'event.json'),
      JSON.stringify({ action: 'completed', workflow_run: data.trigger }),
    );
    writeFileSync(
      join(root, 'bin/gh'),
      `#!${process.execPath}\n` +
        String.raw`
    const fs = require('fs'); const path = require('path');
    fs.appendFileSync('calls.jsonl', JSON.stringify(process.argv.slice(2)) + '\n');
    if (process.env.FAIL_API === '1') process.exit(1);
    const api = JSON.parse(fs.readFileSync('api.json', 'utf8'));
    const endpoint = process.argv[3];
    const match = endpoint.match(/artifacts\/(\d+)\/zip$/);
    if (endpoint.endsWith('/logs')) {
      if (process.env.FAIL_LOGS === '1') process.exit(1);
      if (!process.argv.includes('--allow-escape-sequences') && fs.readFileSync('job.log').includes(0x1b)) {
        console.error('the response contains terminal escape sequences; pass --allow-escape-sequences');
        process.exit(1);
      }
      process.stdout.write(fs.readFileSync('job.log'));
    } else if (match) process.stdout.write(fs.readFileSync(path.resolve(match[1] + '.zip')));
    else process.stdout.write(JSON.stringify(endpoint.includes('/jobs?') ? {jobs:api.jobs} : endpoint.includes('/artifacts?') ? {artifacts:api.artifacts} : api.run));
  `,
      { mode: 0o755 },
    );
    const child = spawnSync(
      process.execPath,
      [resolve('scripts/nightly-ci-summary.mjs')],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(root, 'bin')}:${process.env.PATH}`,
          GITHUB_EVENT_PATH: join(root, 'event.json'),
          GITHUB_REPOSITORY: repository,
          GITHUB_REPOSITORY_ID: String(repositoryId),
          FAIL_API: mode === 'api' ? '1' : '0',
          FAIL_LOGS: mode === 'logs-api' ? '1' : '0',
        },
      },
    );
    expect(child.status, child.stderr).toBe(mode === 'success' ? 0 : 1);
    const result = JSON.parse(
      readFileSync(join(root, '.local/nightly-ci/summary.json'), 'utf8'),
    );
    expect(result.status).toBe(mode === 'success' ? 'success' : 'failure');
    expect(result.evidenceComplete).toBe(mode === 'success');
    if (failingJob) {
      expect(result.failedTests.length).toBe(
        mode === 'node-log' ? 1 : mode === 'python-log' ? 2 : 0,
      );
      if (mode !== 'logs-api')
        expect(
          readFileSync(
            join(root, `.local/nightly-ci/job-logs/${logJobId}.log`),
          ),
        ).toEqual(readFileSync(join(root, 'job.log')));
      else
        expect(result.evidenceProblems.join(' ')).toContain(
          'original job log unavailable',
        );
    }
    const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls.every((call) => call[0] === 'api')).toBe(true);
    expect(
      calls
        .filter((call) => call[1].endsWith('/logs'))
        .every((call) => call.includes('--allow-escape-sequences')),
    ).toBe(true);
    expect(
      calls.some((call) =>
        call.some((arg: string) => /rerun|dispatch/.test(arg)),
      ),
    ).toBe(false);
  },
);

it('schedules the four gates with all test shards and preserves push/PR baselines', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  for (const gate of gates) expect(workflow.jobs[gate]).toBeDefined();
  for (const [gate, ordinary, priority, extra] of [
    ['validate', 'validate-tests', null],
    [
      'tenant-workbench-browser',
      'tenant-workbench-shards',
      'tenant-workbench-priority',
      'tenant-workbench-mixed',
    ],
    [
      'developer-bootstrap',
      'developer-bootstrap-shards',
      'developer-bootstrap-priority',
    ],
  ]) {
    const jobs = [priority, ordinary, extra].filter(
      (name): name is string => !!name,
    );
    for (const name of jobs) {
      const job = workflow.jobs[name];
      expect(job['runs-on']).toBe('ubuntu-latest');
      expect(job.strategy['fail-fast']).toBe(false);
      expect(job.needs.includes('ci-test-plan')).toBe(name !== priority);
      expect(workflow.jobs[gate].needs).toContain(name);
    }
    expect(
      jobs.flatMap((name) => workflow.jobs[name].strategy.matrix.shard).sort(),
    ).toEqual(
      [...integrationShards[gate as keyof typeof integrationShards]].sort(),
    );
    expect(workflow.jobs[gate].needs).toContain('ci-test-plan');
  }
  expect(workflow.jobs['ci-test-plan'].needs).toEqual([
    'pr-scope',
    'ci-build-inputs',
  ]);
  expect(
    workflow.jobs['tenant-workbench-priority'].strategy.matrix.shard,
  ).toEqual([
    'standalone-a',
    'standalone-b',
    'postgres',
    'postgres-b',
    'postgres-c',
  ]);
  expect(
    workflow.jobs['developer-bootstrap-priority'].strategy.matrix.shard,
  ).toEqual(['dispatch', 'dispatch-b', 'schedules']);
  expect(workflow.on.schedule).toEqual([{ cron: '23 18 * * *' }]);
  expect(workflow.concurrency.group).toContain('github.event_name');
  expect(workflow.concurrency.group).toContain('github.run_id');
  expect(workflow.concurrency['cancel-in-progress']).toBe(
    "${{ github.event_name == 'pull_request' }}",
  );
  expect(workflow.jobs['validate-static'].steps[0].with['fetch-depth']).toBe(2);
  for (const gate of ['validate-static', 'developer-bootstrap-shards']) {
    const step = workflow.jobs[gate].steps.find((item: { run?: string }) =>
      item.run?.includes('git fetch --no-tags'),
    );
    expect(step.env.BASE).toBe(
      '${{ github.event.pull_request.base.sha || github.event.before }}',
    );
    expect(step.run).toContain('BASE="$(git rev-parse HEAD^)"');
  }
  const summary = parse(
    readFileSync('.github/workflows/nightly-ci-summary.yml', 'utf8'),
  );
  expect(summary.on.workflow_run).toEqual({
    workflows: ['CI'],
    types: ['completed'],
    branches: ['main'],
  });
  expect(summary.permissions).toEqual({ contents: 'read', actions: 'read' });
  expect(summary.jobs.summarize.if).toContain(
    "github.event.workflow_run.event == 'schedule'",
  );
  expect(summary.jobs.summarize.steps.at(-1).if).toBe('always()');
});

it('runs the evidence verifier only after every prerequisite succeeded', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  for (const gate of gates.filter((gate) => gate !== 'compose-smoke')) {
    const step = workflow.jobs[gate].steps.find((item: { run?: string }) =>
      item.run?.includes('node scripts/ci-shard-evidence.mjs'),
    );
    const successful = Object.fromEntries(
      Object.keys(step.env).map((key) => [key, 'success']),
    );
    const run = (results: Record<string, string>) =>
      spawnSync(
        'bash',
        ['-e', '-c', `node() { echo verifier; }\n${step.run}`],
        {
          env: { ...process.env, ...results },
          encoding: 'utf8',
        },
      );
    for (const key of Object.keys(successful)) {
      const result = run({ ...successful, [key]: 'failure' });
      expect(result.status, `${gate}: ${key}`).toBe(1);
      expect(result.stdout).toBe('');
    }
    const result = run(successful);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('verifier');
  }
});

it('keeps the original one-standalone topology readable in nightly evidence', () => {
  const gate = 'tenant-workbench-browser';
  expect(
    shardsForGate(gate, {
      steps: [{ name: 'Verify complete browser and PostgreSQL partitions' }],
    }),
  ).toEqual([
    'layout-a',
    'layout-b',
    'standalone',
    'mixed',
    'tenant-admin',
    'postgres',
    'postgres-b',
  ]);
});

it('keeps the quality registry and public Host fixtures on the native shard', () => {
  for (const scenario of qualityRegressionScenarios) {
    if (scenario.group !== 'native') continue;
    for (const file of scenario.files)
      expect(validationShard(file), file).toBe('native');
  }
  for (const entry of inventory().entries) {
    if (entry.group === 'publicHost')
      expect(validationShard(entry.file), entry.file).toBe('native');
  }
});
