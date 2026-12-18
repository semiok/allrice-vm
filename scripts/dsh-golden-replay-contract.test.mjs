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
};
const proof = (value, status = 'passed', count) => {
  const title = check.testName.replace('%s', value);
  return {
    title,
    fullName: `contract-1 ${title}`,
    status,
    meta: count === undefined ? {} : { dshGoldenReplay: { [metric]: count } },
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
});
