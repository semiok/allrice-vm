import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sha256 } from './evidence.mjs';

const scenarios = ['workbench-4', 'workbench-15', 'lifecycle', 'guest'];
const phases = {
  'workbench-4': ['workbench-summary', 'host-journal'],
  'workbench-15': ['workbench-summary', 'host-journal'],
  lifecycle: ['recovery', 'physical-idle-stop', 'host-journal'],
  guest: ['employee-probe', 'sealed-volumes', 'archive-exclusion'],
};

export function collectMatrix(candidate, evidence) {
  assert.match(candidate, /^[0-9a-f]{40}$/);
  assert.equal(evidence.length, scenarios.length);
  assert.equal(
    new Set(evidence.map(({ result }) => result.runId)).size,
    scenarios.length,
    'a scenario reused a run identity',
  );
  const verified = [];
  for (const scenario of scenarios) {
    const matching = evidence.filter(
      ({ result }) => result.scenario === scenario,
    );
    assert.equal(matching.length, 1, 'missing or duplicated scenario');
    const [{ result, observations }] = matching;
    assert.equal(result.candidate, candidate);
    assert.equal(result.status, 'passed');
    assert.equal(result.observationsSha256, sha256(observations));
    const rows = observations
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const start = rows[0];
    assert.equal(start.event, 'start');
    assert.equal(start.kind, 'real-acceptance');
    assert.equal(start.candidate, candidate);
    assert.equal(start.scenario, scenario);
    assert.equal(start.runId, result.runId);
    assert.ok(
      !rows.some(
        ({ event }) =>
          event === 'first-failure' || event === 'cleanup-unconfirmed',
      ),
    );
    for (const event of phases[scenario])
      assert.ok(
        rows.some((row) => row.event === event),
        'scenario evidence missing',
      );
    const { event, ...cleanup } = rows.at(-1);
    assert.equal(event, 'cleanup');
    assert.deepEqual(cleanup, result.release);
    assert.equal(cleanup.runId, result.runId);
    assert.ok(cleanup.vm === 'stopped' || cleanup.vm === 'absent');
    assert.equal(cleanup.diskDetached, true);
    assert.deepEqual(cleanup.liveJobs, []);
    assert.deepEqual(cleanup.forwardedPorts, []);
    const workbench = scenario.startsWith('workbench-')
      ? rows.filter(({ event }) => event === 'workbench-summary')
      : undefined;
    if (workbench) {
      assert.deepEqual(
        workbench.map(({ mode }) => mode),
        ['quiet', 'two-active'],
      );
      assert.ok(
        workbench.every(
          ({ selectedMs, usableMs }) =>
            selectedMs.n === 100 && usableMs.n === 100,
        ),
      );
    }
    if (scenario === 'guest')
      assert.deepEqual(
        rows
          .filter(({ event }) => event === 'employee-probe')
          .map(({ index }) => index),
        [0, 1],
      );
    verified.push({ scenario, release: cleanup, workbench });
  }
  return { candidate, status: 'passed', scenarios: verified };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { candidate: { type: 'string' } },
    });
    const evidence = positionals.map((path) => ({
      result: JSON.parse(readFileSync(join(path, 'result.json'), 'utf8')),
      observations: readFileSync(join(path, 'observations.ndjson'), 'utf8'),
    }));
    console.log(
      JSON.stringify(collectMatrix(values.candidate, evidence), null, 2),
    );
  } catch {
    console.error('STAGE_A_MATRIX_UNPROVED');
    process.exitCode = 1;
  }
}
