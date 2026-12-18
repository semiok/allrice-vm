import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import {
  evaluateReplay,
  readReplayContract,
  selectedTestPattern,
} from './dsh-golden-replay-contract.mjs';

const root = resolve(import.meta.dirname, '..');
const testFile = 'apps/worker/test/p25/dsh-journal-replay.test.ts';
const check = {
  id: 'journal-replay-question',
  testFile,
  testName: 'answers %s with the recorded proof once, then continues it',
  cases: ['parked-question', 'answered-question'],
};
const metric = 'duplicateExecutionsOrCharges';
const event = 'allrice/input/answered';
const contract = {
  checks: [check],
  samples: { 'question-card': [check.id] },
  privateEvents: { [event]: [check.id] },
  zeroLossChecks: { [metric]: [check.id] },
  observations: { [metric]: [check.id] },
};
const proof = (value, status = 'passed', count = 0, corpus = 'contract-1') => {
  const title = check.testName.replace('%s', value);
  return {
    title,
    fullName: `${corpus} ${title}`,
    ancestorTitles: [
      'DSH journal contract corpus',
      `${corpus} under the installed runtime`,
    ],
    status,
    meta:
      count === null
        ? {}
        : { dshGoldenReplay: { [metric]: { checked: 1, count } } },
  };
};
const evidence = (...assertionResults) => [
  { testResults: [{ name: resolve(root, testFile), assertionResults }] },
];

it('requires every named case to execute before publishing an observed zero', () => {
  const parked = proof('parked-question');
  const answered = proof('answered-question');
  for (const reports of [
    [],
    evidence(parked),
    evidence(parked, { ...answered, status: 'skipped' }),
    evidence(parked, { ...answered, status: 'failed' }),
    evidence(parked, answered, answered),
    evidence(parked, proof('a different question')),
  ]) {
    const result = evaluateReplay(root, contract, reports);
    expect(result.complete).toBe(false);
    expect(result.samples['question-card'].passed).toBe(false);
    expect(result.privateEvents[event].passed).toBe(false);
    expect(result.zeroLoss[metric]).toBeNull();
  }
  const result = evaluateReplay(root, contract, evidence(parked, answered));
  expect(result.complete).toBe(true);
  expect(result.zeroLoss[metric]).toBe(0);
  expect(result.zeroLossEvidence[metric].checked).toBe(2);
  const missing = evaluateReplay(
    root,
    contract,
    evidence(parked, proof('answered-question', 'passed', null)),
  );
  expect(missing.complete).toBe(false);
  expect(missing.zeroLoss[metric]).toBeNull();
});

it('preserves measurements from a missing registration and blocks that report', () => {
  const other = proof('different-question', 'failed', 3);
  const result = evaluateReplay(
    root,
    contract,
    evidence(proof('parked-question'), proof('answered-question'), other),
  );
  expect(result.zeroLoss[metric]).toBe(3);
  expect(result.complete).toBe(false);
  expect(result.unexpectedObservations).toEqual([
    { metric, test: other.fullName },
  ]);
});

it('requires each case to observe its minimum even when another case supplies enough observations', () => {
  const checked = {
    ...contract,
    minimumChecked: { [metric]: { sources: { [check.id]: [2, 2] } } },
  };
  const parked = proof('parked-question');
  const answered = proof('answered-question');
  answered.meta.dshGoldenReplay[metric].checked = 3;
  const partial = evaluateReplay(root, checked, evidence(parked, answered));
  expect(partial.complete).toBe(false);
  expect(partial.zeroLoss[metric]).toBeNull();
  expect(partial.insufficientObservations).toEqual([
    { metric, test: parked.fullName, checked: 1, minimum: 2 },
  ]);

  // A confirmed duplicate on the last probe must survive incomplete evidence.
  answered.meta.dshGoldenReplay[metric].count = 1;
  expect(
    evaluateReplay(root, checked, evidence(parked, answered)).zeroLoss[metric],
  ).toBe(1);

  parked.meta.dshGoldenReplay[metric].checked = 2;
  answered.meta.dshGoldenReplay[metric].count = 0;
  const newerParked = proof('parked-question', 'passed', 0, 'contract-2');
  const newerAnswered = proof('answered-question', 'passed', 0, 'contract-2');
  const scoped = {
    ...checked,
    checks: [
      { ...check, suites: [parked.ancestorTitles, newerParked.ancestorTitles] },
    ],
    minimumChecked: {
      [metric]: { ...checked.minimumChecked[metric], corpus: 'contract-1' },
    },
  };
  expect(
    evaluateReplay(
      root,
      scoped,
      evidence(parked, answered, newerParked, newerAnswered),
    ).complete,
  ).toBe(true);
});

it('requires both corpus instances and rejects a same-title test in another suite', () => {
  const suites = ['contract-1', 'contract-2'].map(
    (corpus) => proof('parked-question', 'passed', 0, corpus).ancestorTitles,
  );
  const same = { ...contract, checks: [{ ...check, suites }] };
  const one = proof('parked-question');
  const two = proof('answered-question');
  const second = proof('parked-question', 'passed', 0, 'contract-2');
  const fourth = proof('answered-question', 'passed', 0, 'contract-2');
  expect(evaluateReplay(root, same, evidence(one, two, second)).complete).toBe(
    false,
  );
  expect(
    evaluateReplay(root, same, evidence(one, two, second, fourth)).complete,
  ).toBe(true);
  expect(
    evaluateReplay(
      root,
      same,
      evidence(one, two, second, {
        ...fourth,
        ancestorTitles: ['another suite'],
      }),
    ).complete,
  ).toBe(false);
  expect(
    evaluateReplay(root, contract, evidence(one, two, second)).complete,
  ).toBe(false);
});

it('reports concrete losses from finished probes even if a later assertion failed', () => {
  const result = evaluateReplay(
    root,
    contract,
    evidence(proof('parked-question'), proof('answered-question', 'failed', 2)),
  );
  expect(result.complete).toBe(false);
  expect(result.zeroLoss[metric]).toBe(2);
  expect(result.zeroLossEvidence[metric].complete).toBe(false);
  expect(
    evaluateReplay(
      root,
      contract,
      evidence(
        proof('parked-question'),
        proof('answered-question', 'passed', -1),
      ),
    ).zeroLoss[metric],
  ).toBeNull();
});

it('selects the registered cases by exact title suffix, independent of suite nesting', () => {
  const match = new RegExp(selectedTestPattern([check]));
  expect(match.test(proof('parked-question').fullName)).toBe(true);
  expect(match.test(proof('answered-question').fullName)).toBe(true);
  expect(match.test(proof('different-question').fullName)).toBe(false);
  expect(match.test(`${proof('parked-question').fullName} extra`)).toBe(false);
});

it('rejects missing sample categories, private events and zero-loss counters', async () => {
  const compatibility = JSON.parse(
    await readFile(resolve(root, 'apps/worker/dsh/compatibility.json'), 'utf8'),
  );
  const reviewed = await readReplayContract(root, compatibility);
  expect(Object.keys(reviewed.samples)).toHaveLength(12);
  expect(Object.keys(reviewed.privateEvents)).toHaveLength(4);
  expect(Object.keys(reviewed.zeroLossChecks)).toHaveLength(8);
  for (const [group, key] of [
    ['samples', 'employee-session'],
    ['privateEvents', event],
    ['zeroLossChecks', metric],
  ]) {
    const incomplete = globalThis.structuredClone(compatibility);
    delete incomplete.goldenReplayContract[group][key];
    await expect(readReplayContract(root, incomplete)).rejects.toThrow();
  }
  const fewerCases = globalThis.structuredClone(compatibility);
  fewerCases.goldenReplay.find(
    ({ id }) => id === 'unknown-original-acceptance',
  ).cases = ['committed'];
  await expect(readReplayContract(root, fewerCases)).rejects.toThrow(
    'reviewed cases changed',
  );
  const noTransfer = globalThis.structuredClone(compatibility);
  noTransfer.goldenReplayContract.samples['brand-media'] = [
    'brand-provenance-and-transfer',
  ];
  await expect(readReplayContract(root, noTransfer)).rejects.toThrow(
    'golden replay evidence for brand-media',
  );
});

it('locks ungrouped mandatory checks and rejects borrowing another replay test', async () => {
  const compatibility = JSON.parse(
    await readFile(resolve(root, 'apps/worker/dsh/compatibility.json'), 'utf8'),
  );
  const missing = globalThis.structuredClone(compatibility);
  missing.goldenReplay = missing.goldenReplay.filter(
    ({ id }) => id !== 'runtime-generation',
  );
  await expect(readReplayContract(root, missing)).rejects.toThrow(
    'golden replay is missing reviewed check runtime-generation',
  );
  const replaced = globalThis.structuredClone(compatibility);
  replaced.goldenReplay.find(
    ({ id }) => id === 'journal-replay-bootstrap-reference',
  ).testName = 'refuses a one-byte edit before installing the changed journal';
  await expect(readReplayContract(root, replaced)).rejects.toThrow(
    'unexpected golden replay evidence alias',
  );
  const duplicate = globalThis.structuredClone(compatibility);
  duplicate.goldenReplay.push({
    ...duplicate.goldenReplay.find(({ id }) => id === 'runtime-generation'),
    id: 'unreviewed-copy',
  });
  await expect(readReplayContract(root, duplicate)).rejects.toThrow(
    'unexpected golden replay evidence alias',
  );
});
