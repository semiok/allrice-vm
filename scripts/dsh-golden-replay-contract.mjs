import assert from 'node:assert/strict';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

// Preserve the reviewed minimum when adding selectors to the compatibility
// manifest. Retiring evidence requires an explicit change to this baseline.
import minimum from './dsh-golden-replay-requirements.json' with { type: 'json' };

const corpusRoot = 'apps/worker/src/harness/fixtures/dsh-journal-v4';
const corpusSuites = {
  session: 'DSH journal contract corpus',
  control: 'DSH schedule control corpus',
};

const testPath = /^(?:apps|packages|scripts)\/[\w./-]+\.test\.[cm]?[jt]sx?$/;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const names = (check) =>
  check.cases?.map((value) => check.testName.replace('%s', () => value)) ?? [
    check.testName,
  ];

export function selectedTestPattern(checks) {
  return `(?:^| )(?:${checks.flatMap(names).map(escape).join('|')})$`;
}

/** Shared by the static distribution check and the runner. Contract entries
 * must point to collected tests in the checkout, never external evidence. */
export async function readReplayContract(root, compatibility, legacyIds = []) {
  const contract = compatibility.goldenReplayContract;
  assert.equal(contract?.schemaVersion, 1, 'invalid golden replay schema');
  const checks = new Map();
  const sources = new Map();
  const configurationByFile = new Map();
  const selectedByTest = new Map();
  const realRoot = await realpath(root);
  const corpora = (
    await readdir(resolve(realRoot, corpusRoot), { withFileTypes: true })
  )
    .filter((entry) => entry.isDirectory() && /^contract-\d+$/.test(entry.name))
    .map(({ name }) => name)
    .sort();
  assert.ok(corpora.length > 0, 'no readable DSH replay corpus');
  for (const check of compatibility.goldenReplay) {
    const { id, testFile, testName, cases, run, requiresPostgres, corpus } =
      check;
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
    assert.ok(
      !testName.includes('%s') || cases !== undefined,
      `explicit golden replay cases required for ${id}`,
    );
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
    if (corpus !== undefined)
      assert.ok(
        Object.hasOwn(corpusSuites, corpus),
        `invalid replay corpus for ${id}`,
      );
    for (const name of names(check)) {
      const key = JSON.stringify([testFile, name]);
      const selection = selectedByTest.get(key) ?? [];
      selection.push(id);
      selectedByTest.set(key, selection);
    }
    checks.set(id, {
      ...check,
      suites:
        corpus === undefined
          ? null
          : corpora.map((name) => [
              corpusSuites[corpus],
              `${name} under the installed runtime`,
            ]),
    });
  }
  for (const id of legacyIds)
    assert.ok(checks.has(id), `golden replay is missing ${id}`);
  const aliases = [...selectedByTest.values()]
    .filter((ids) => ids.length > 1)
    .map((ids) => ids.sort())
    .sort();
  assert.deepEqual(
    aliases,
    minimum.aliases,
    'unexpected golden replay evidence alias',
  );
  for (const [id, required] of Object.entries(minimum.checks)) {
    const check = checks.get(id);
    assert.ok(check, `golden replay is missing reviewed check ${id}`);
    const { cases: requiredCases, ...identity } = required;
    assert.deepEqual(
      check.cases,
      requiredCases,
      `reviewed cases changed for ${id}`,
    );
    assert.deepEqual(
      { ...check, id: undefined, cases: undefined, suites: undefined },
      { ...identity, id: undefined, cases: undefined, suites: undefined },
      `reviewed test identity changed for ${id}`,
    );
  }
  for (const [group, required] of Object.entries(minimum.groups)) {
    assert.deepEqual(
      Object.keys(contract[group] ?? {}).sort(),
      Object.keys(required).sort(),
    );
    for (const [key, refs] of Object.entries(contract[group]))
      assert.ok(
        Array.isArray(refs) &&
          required[key].every((id) => refs.includes(id)) &&
          refs.every((id) => checks.has(id)) &&
          new Set(refs).size === refs.length,
        `missing, duplicate or unknown golden replay evidence for ${key}`,
      );
  }
  for (const [key, refs] of Object.entries(contract.observations))
    assert.ok(
      refs.every((id) => contract.zeroLossChecks[key].includes(id)),
      `unbound observations for ${key}`,
    );
  for (const [metric, { corpus, sources }] of Object.entries(
    minimum.minimumChecked,
  ))
    for (const [id, counts] of Object.entries(sources))
      assert.ok(
        contract.observations[metric]?.includes(id) &&
          (!corpus || (corpora.includes(corpus) && checks.get(id).corpus)) &&
          counts.length === names(checks.get(id)).length &&
          counts.every((count) => Number.isSafeInteger(count) && count > 0),
        `invalid replay observation minimum for ${metric} in ${id}`,
      );
  return {
    ...contract,
    checks: [...checks.values()],
    minimumChecked: minimum.minimumChecked,
  };
}

const resultPath = (root, file) => relative(root, file).split(sep).join('/');
function caseStatus(matches, suites) {
  if (!matches.length) return 'missing';
  if (matches.some((test) => test.status === 'failed')) return 'failed';
  if (matches.some((test) => test.status !== 'passed')) return 'incomplete';
  if (!suites) return matches.length === 1 ? 'passed' : 'duplicate';
  const identities = matches.map((test) => JSON.stringify(test.ancestorTitles));
  if (new Set(identities).size !== identities.length) return 'duplicate';
  return identities.length === suites.length &&
    suites.every((suite) => identities.includes(JSON.stringify(suite)))
    ? 'passed'
    : 'unverified-corpus';
}

const observation = (test, metric) => test.meta?.dshGoldenReplay?.[metric];

export function evaluateReplay(root, contract, reports) {
  const suites = reports.flatMap((report) => report.testResults);
  const results = contract.checks.map((check) => {
    const files = suites.filter(
      (suite) => resultPath(root, suite.name) === check.testFile,
    );
    const file = files.length === 1 ? files[0] : undefined;
    const expected = names(check).map((name) => {
      const tests = (file?.assertionResults ?? []).filter(
        (test) => test.title === name,
      );
      return {
        name,
        status: caseStatus(tests, check.suites),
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

  const collected = suites.flatMap((suite) => suite.assertionResults);
  const insufficientObservations = [];
  const unexpectedObservations = collected.flatMap((test) =>
    Object.keys(test.meta?.dshGoldenReplay ?? {})
      .filter((metric) => !Object.hasOwn(contract.zeroLossChecks, metric))
      .map((metric) => ({ metric, test: test.fullName })),
  );
  const counters = Object.fromEntries(
    Object.entries(contract.zeroLossChecks).map(([metric, refs]) => {
      const evidence = refs.map((id) => byId.get(id));
      const sources = contract.observations[metric].map((id) => byId.get(id));
      const required = new Map();
      const minimum = contract.minimumChecked?.[metric];
      for (const { id, cases, tests } of sources) {
        const minimumByCase = minimum?.sources[id];
        const minimumByTitle = new Map(
          cases.map(({ name }, index) => [name, minimumByCase?.[index] ?? 1]),
        );
        for (const test of tests)
          required.set(
            test,
            !minimum?.corpus ||
              test.ancestorTitles?.includes(
                `${minimum.corpus} under the installed runtime`,
              )
              ? minimumByTitle.get(test.title)
              : 1,
          );
      }
      let count = 0;
      let checked = 0;
      let complete =
        evidence.every((result) => result.status === 'passed') &&
        sources.every((result) => result.status === 'passed');

      for (const test of collected) {
        const measurement = observation(test, metric);
        if (measurement === undefined) {
          if (required.has(test)) complete = false;
          continue;
        }
        if (!required.has(test)) {
          complete = false;
          unexpectedObservations.push({ metric, test: test.fullName });
        }
        if (Number.isSafeInteger(measurement?.count) && measurement.count >= 0)
          count += measurement.count;
        else complete = false;
        if (
          Number.isSafeInteger(measurement?.checked) &&
          measurement.checked > 0
        ) {
          checked += measurement.checked;
          const minimum = required.get(test);
          if (minimum !== undefined && measurement.checked < minimum) {
            complete = false;
            insufficientObservations.push({
              metric,
              test: test.fullName,
              checked: measurement.checked,
              minimum,
            });
          }
        } else complete = false;
      }
      return [
        metric,
        {
          count: count > 0 || (complete && checked > 0) ? count : null,
          checked,
          complete: complete && checked > 0,
          checks: refs,
          observations: contract.observations[metric],
        },
      ];
    }),
  );
  return {
    complete:
      results.every(({ status }) => status === 'passed') &&
      Object.values(counters).every(({ complete }) => complete) &&
      unexpectedObservations.length === 0,
    samples: summarize(contract.samples),
    privateEvents: summarize(contract.privateEvents),
    zeroLoss: Object.fromEntries(
      Object.entries(counters).map(([key, { count }]) => [key, count]),
    ),
    zeroLossEvidence: counters,
    unexpectedObservations,
    insufficientObservations,
    checks: results.map(({ id, file, status, cases }) => ({
      id,
      file,
      status,
      cases,
    })),
  };
}
