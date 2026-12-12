import { execFile } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
  benchmarkEnvironment,
  benchmarkPlan,
  runBenchmarkVm,
} from './materials-benchmark-qa.mjs';

it('pins the msb home, config and all writable paths to the chosen QA root', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'materials-qa-'));
  try {
    const config = join(home, 'msb-config.json');
    const keys = [
      'cache',
      'sandboxes',
      'volumes',
      'snapshots',
      'logs',
      'secrets',
    ];
    const paths = Object.fromEntries(keys.map((key) => [key, join(home, key)]));
    writeFileSync(config, JSON.stringify({ home, paths }));
    expect(benchmarkEnvironment(home)).toEqual({
      HOME: home,
      MSB_HOME: home,
      MSB_CONFIG_PATH: config,
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
    });
    symlinkSync(home, paths.logs);
    expect(() => benchmarkEnvironment(home)).toThrow();
    writeFileSync(
      config,
      JSON.stringify({ home, paths: { ...paths, cache: tmpdir() } }),
    );
    expect(() => benchmarkEnvironment(home)).toThrow(/cache/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('plans from verified volumes and requirements before staging any solver', () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL(
        '../../skills/industry/materials-phase1/pack-manifest.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const sealed = manifest.vm.readOnlyVolumes.filter(
    (v) => v.status === 'sealed',
  );
  const launch = { readOnlyVolumes: sealed };
  expect(() => benchmarkPlan(manifest, launch, false)).toThrow(/chem-qe/);
  const plan = benchmarkPlan(manifest, launch, true);
  expect(plan.selected).toHaveLength(7);
  expect(plan.skipped).toEqual([
    'mat-qe-dft-convergence',
    'mat-lammps-elastic-md',
    'mat-mlip-mace-chgnet',
  ]);
  const withLammps = [
    ...sealed,
    manifest.vm.readOnlyVolumes.find((v) => v.artifactId === 'chem-lammps'),
  ];
  expect(
    benchmarkPlan(manifest, { readOnlyVolumes: withLammps }, true).skipped,
  ).toEqual(plan.skipped);
  for (const id of ['materials-oqmd', 'materials-crystal', 'materials-fonts'])
    expect(() =>
      benchmarkPlan(
        manifest,
        { readOnlyVolumes: sealed.filter((v) => v.artifactId !== id) },
        true,
      ),
    ).toThrow(id);
});

function scenario(fault) {
  const name = 'this-run',
    imageRef = 'qa-image';
  const own = { name, image: imageRef, created_at: 'now', status: 'Running' };
  const rows = [{ ...own, name: 'other-run' }];
  if (fault === 'occupied') rows.push(own);
  const calls = [],
    evidence = {};
  function cli(signal, op, arg) {
    signal.throwIfAborted();
    calls.push(op);
    if (op === 'list') return JSON.stringify(rows);
    if (op === 'create') {
      rows.push(own);
      if (fault === 'late-create') throw Error('registration failed');
      return;
    }
    expect(arg).toBe(name);
    if (op === 'stop') {
      if (fault === 'stop') throw Error('still running');
      own.status = 'Stopped';
      if (fault === 'late-stop') throw Error('stop error');
      if (fault === 'replaced') own.created_at = 'later';
    } else if (op === 'rm') {
      if (fault === 'rm') throw Error('rm error');
      rows.pop();
    }
  }
  const save = (key, value) => {
    evidence[key] = value;
  };
  const result = runBenchmarkVm(
    { name, imageRef, cli, save },
    [],
    async (createdAt) => {
      expect(createdAt).toBe('now');
      if (fault === 'late-stop') throw Error('numeric failure');
      return 'checked';
    },
  );
  return { result, calls, evidence, rows };
}

it('returns the checked result only after confirmed removal', async () => {
  const { result, calls, evidence, rows } = scenario();
  await expect(result).resolves.toBe('checked');
  expect(calls.slice(-2)).toEqual(['rm', 'list']);
  expect(rows.map((row) => row.name)).toEqual(['other-run']);
  expect(evidence['cleanup.json']).toMatchObject({
    state: 'absent',
    primaryError: null,
    cleanupErrors: [],
  });
});

it('reclaims a partially created VM and keeps a failed run separate from a late stop error', async () => {
  for (const [fault, primaryError, cleanupErrors] of [
    ['late-create', 'registration failed', []],
    ['late-stop', 'numeric failure', ['stop error']],
  ]) {
    const { result, evidence } = scenario(fault);
    await expect(result).rejects.toMatchObject({
      errors: [primaryError, ...cleanupErrors].map((message) =>
        expect.objectContaining({ message }),
      ),
    });
    expect(evidence['cleanup.json']).toMatchObject({
      state: 'absent',
      primaryError,
      cleanupErrors,
    });
  }
});

it.each([
  ['stop', 'Running'],
  ['rm', 'Stopped'],
  ['replaced', 'unconfirmed'],
])('rejects incomplete cleanup on %s', async (fault, state) => {
  const { result, calls, evidence } = scenario(fault);
  await expect(result).rejects.toThrow(AggregateError);
  if (fault !== 'rm') expect(calls).not.toContain('rm');
  expect(evidence['cleanup.json'].state).toBe(state);
  expect(evidence['cleanup.json'].cleanupErrors.length).toBeGreaterThan(0);
});

it('does not touch a pre-existing VM even if the image matches', async () => {
  const { result, calls } = scenario('occupied');
  await expect(result).rejects.toThrow();
  expect(calls).toEqual(['list']);
});

it.each([
  ['create', 'SIGTERM'],
  ['guest', 'SIGINT'],
  ['log-failure', 'SIGTERM'],
  ['guest', 'TimeoutError'],
  ['cleanup', 'SIGTERM'],
  ['stop', 'TimeoutError'],
])(
  'joins the cancelled command and cleans up with independent deadlines during %s (%s)',
  async (phase, cause) => {
    // Deliver real process signals only in a short-lived fixture. No shared
    // registry, msb binary or VM is involved.
    const fixture = fileURLToPath(
      new URL('./materials-benchmark-interrupt.fixture.mjs', import.meta.url),
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fixture, phase, cause],
      { timeout: 8000, killSignal: 'SIGKILL' },
    );
    const { rows, cleanup, log, archive } = JSON.parse(stdout);
    expect(rows[0]).toEqual({ name: 'other', status: 'Running' });
    if (phase === 'stop') {
      expect(rows[1]).toMatchObject({ name: 'mine', status: 'Running' });
      expect(cleanup.state).toBe('Running');
      expect(cleanup.cleanupErrors[0]).toContain('TimeoutError');
      return;
    }
    expect(rows).toHaveLength(1);
    if (phase === 'guest') {
      expect(log).toBe('CHECKED first\nRUNNING second');
      expect(archive).toBe('first receipt');
      expect(cleanup.diagnosticErrors).toEqual([]);
    } else if (phase === 'log-failure') {
      expect(cleanup.diagnosticErrors).toEqual(['failed.log: log unavailable']);
      expect(archive).toBe('first receipt');
    } else expect(archive).toBeUndefined();
    expect(cleanup).toMatchObject({
      state: 'absent',
      createdAt: 'current',
      primaryError: expect.stringContaining(cause),
      cleanupErrors: [],
    });
    if (phase !== 'cleanup') expect(cleanup.primaryError).toContain('SIGKILL');
  },
  10000,
);
