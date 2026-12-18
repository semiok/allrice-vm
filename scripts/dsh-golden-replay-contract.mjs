import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

const mandatoryGroups = {
  samples: [
    'employee-session',
    'multi-turn-tools',
    'compacted-session',
    'personal-memory',
    'brand-media',
    'team',
    'subagent',
    'question-card',
    'file-attachment',
    'schedule',
    'unknown-outcome',
    'multi-tenant',
  ],
  privateEvents: [
    'allrice/wait/checkpoint',
    'allrice/wait/continued',
    'allrice/input/request',
    'allrice/input/answered',
  ],
  zeroLossChecks: [
    'unauthorizedDeletions',
    'unrecognizedObjects',
    'requiredContinuationFailures',
    'crossPrincipalMisbindings',
    'duplicateExecutionsOrCharges',
    'lostAttachmentsToolResultsOrPendingTasks',
    'protectedDeliveriesAfterRevocation',
    'objectsWithUnknownMigrationStatus',
  ],
};

const testPath = /^(?:apps|packages|scripts)\/[\w./-]+\.test\.[cm]?[jt]sx?$/;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const names = (check) =>
  check.cases?.map((value) => check.testName.replace('%s', () => value)) ?? [
    check.testName,
  ];
const pattern = (name) => name.split('%s').map(escape).join('.+');

export function selectedTestPattern(checks) {
  return `(?:^| )(?:${checks.flatMap(names).map(pattern).join('|')})$`;
}

/** Shared by the static distribution check and the runner. Contract entries
 * must point to collected tests in the checkout, never external evidence. */
export async function readReplayContract(root, compatibility, legacyIds = []) {
  const contract = compatibility.goldenReplayContract;
  assert.equal(contract?.schemaVersion, 1, 'invalid golden replay schema');
  const checks = new Map();
  const sources = new Map();
  const configurationByFile = new Map();
  const realRoot = await realpath(root);
  for (const check of compatibility.goldenReplay) {
    const { id, testFile, testName, cases, run, requiresPostgres } = check;
    assert.match(id, /^[a-z][a-z0-9-]+$/);
    assert.ok(!checks.has(id), `duplicate golden replay ${id}`);
    assert.match(testFile, testPath, `invalid golden replay path ${testFile}`);
    assert.ok(
      !testFile.split('/').some((part) => !part || part.startsWith('.')),
      `invalid golden replay path ${testFile}`,
    );
    assert.ok(typeof testName === 'string' && testName.trim(), id);
    assert.ok(run === undefined || run === 'selected', id);
    assert.ok(requiresPostgres === undefined || requiresPostgres === true, id);
    const configuration = { run, requiresPostgres };
    if (configurationByFile.has(testFile))
      assert.deepEqual(
        configurationByFile.get(testFile),
        configuration,
        `mixed run configuration for ${testFile}`,
      );
    else configurationByFile.set(testFile, configuration);
    if (cases !== undefined)
      assert.ok(
        testName.split('%s').length === 2 &&
          Array.isArray(cases) &&
          cases.length > 0 &&
          cases.every((name) => typeof name === 'string' && name.trim()) &&
          new Set(cases).size === cases.length,
        `invalid golden replay cases for ${id}`,
      );
    if (!sources.has(testFile)) {
      const path = await realpath(resolve(realRoot, testFile));
      assert.equal(
        path,
        resolve(realRoot, testFile),
        `indirect path ${testFile}`,
      );
      sources.set(testFile, await readFile(path, 'utf8'));
    }
    assert.ok(
      sources.get(testFile).includes(testName),
      `golden replay ${id} points at a missing test`,
    );
    checks.set(id, check);
  }
  for (const id of legacyIds)
    assert.ok(checks.has(id), `golden replay is missing ${id}`);
  for (const [group, keys] of Object.entries(mandatoryGroups)) {
    assert.deepEqual(
      Object.keys(contract[group] ?? {}).sort(),
      [...keys].sort(),
    );
    for (const [key, refs] of Object.entries(contract[group]))
      assert.ok(
        Array.isArray(refs) &&
          refs.length > 0 &&
          refs.every((id) => checks.has(id)) &&
          new Set(refs).size === refs.length,
        `missing, duplicate or unknown golden replay evidence for ${key}`,
      );
  }
  return { ...contract, checks: [...checks.values()] };
}

const resultPath = (root, file) => relative(root, file).split(sep).join('/');
const caseStatus = (matches) => {
  if (!matches.length) return 'missing';
  if (matches.some((test) => test.status === 'failed')) return 'failed';
  if (matches.some((test) => test.status !== 'passed')) return 'incomplete';
  return 'passed';
};

export function evaluateReplay(root, contract, reports) {
  const suites = reports.flatMap((report) => report.testResults);
  const results = contract.checks.map((check) => {
    const files = suites.filter(
      (suite) => resultPath(root, suite.name) === check.testFile,
    );
    const file = files.length === 1 ? files[0] : undefined;
    const expected = names(check).map((name) => {
      const match = new RegExp(`^${pattern(name)}$`);
      const tests = (file?.assertionResults ?? []).filter((test) =>
        match.test(test.title),
      );
      // Full suites may replay the same title in multiple readable corpora.
      // Their complete Vitest identity still has to be unique.
      const unique = new Set(tests.map((test) => test.fullName)).size;
      return {
        name,
        status:
          tests.length !== unique || (check.run && tests.length > 1)
            ? 'duplicate'
            : caseStatus(tests),
        tests,
      };
    });
    const cases = expected.map(({ name, status, tests }) => ({
      name,
      status,
      executed: tests.filter(({ status }) => status === 'passed').length,
    }));
    return {
      id: check.id,
      file: check.testFile,
      status: expected.every(({ status }) => status === 'passed')
        ? 'passed'
        : 'unverified',
      cases,
      tests: expected.flatMap(({ tests }) => tests),
    };
  });
  const byId = new Map(results.map((result) => [result.id, result]));
  const summarize = (group) =>
    Object.fromEntries(
      Object.entries(group).map(([key, refs]) => [
        key,
        {
          passed: refs.every((id) => byId.get(id)?.status === 'passed'),
          checks: refs,
        },
      ]),
    );

  const counters = Object.fromEntries(
    Object.entries(contract.zeroLossChecks).map(([metric, refs]) => {
      const evidence = refs.map((id) => byId.get(id));
      const tests = new Set(evidence.flatMap((result) => result.tests));
      let observed = 0;
      let complete = evidence.every((result) => result.status === 'passed');
      for (const test of tests) {
        const count = test.meta?.dshGoldenReplay?.[metric];
        if (count === undefined) continue;
        if (Number.isSafeInteger(count) && count >= 0) observed += count;
        else complete = false;
      }
      // An assertion proving absence contributes zero. A failed or missing
      // assertion is inconclusive unless a probe recorded a concrete count.
      return [
        metric,
        {
          count: complete || observed > 0 ? observed : null,
          complete,
          checks: refs,
        },
      ];
    }),
  );
  return {
    complete:
      results.every(({ status }) => status === 'passed') &&
      Object.values(counters).every(({ complete }) => complete),
    samples: summarize(contract.samples),
    privateEvents: summarize(contract.privateEvents),
    zeroLoss: Object.fromEntries(
      Object.entries(counters).map(([key, { count }]) => [key, count]),
    ),
    zeroLossEvidence: counters,
    checks: results.map(({ id, file, status, cases }) => ({
      id,
      file,
      status,
      cases,
    })),
  };
}
