/* global structuredClone */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectMatrix } from './matrix.mjs';
import { parseM1Process } from './m1-resources.mjs';
import {
  distribution,
  guestBudgetBytes,
  hostTimeline,
  idleMs,
  resourceSummary,
  sha256,
  verifyArchive,
  verifyDisks,
  verifyEmployeeProbe,
  verifyStop,
} from './evidence.mjs';
import {
  checkLease,
  preflight,
  root,
  verifyCleanup,
  verifyOwnership,
} from './run.mjs';

const hash = (c) => c.repeat(64);
const candidate = 'a'.repeat(40);
const lease = {
  kind: 'stage-a-disposable',
  repository: 'semiok/allrice-vm',
  scenario: 'guest',
  candidate,
  vmId: 'fixture-vm',
  personId: 'fixture-person',
  receipt: 'lease-receipt',
  runId: 'qa-a8-fixture',
  origin: 'http://127.0.0.1:3260',
  driverSha256: hash('b'),
  expiresAtMs: 200_000,
};
const scope = {
  vmId: lease.vmId,
  first: 'one',
  last: 'two',
  phase: 'lifecycle',
};
const initial = {
  vm: scope.vmId,
  jobId: 'one',
  generation: '1',
  pid: 10,
  birth: '10:1',
};
const replacement = {
  vm: scope.vmId,
  jobId: 'two',
  generation: '2',
  pid: 10,
  birth: '10:2',
};
const events = [
  { ...initial, kind: 'spawn', seq: 51, atMs: 0 },
  { ...initial, kind: 'exit', seq: 52, atMs: 100, signal: 'SIGKILL' },
  { ...replacement, kind: 'spawn', seq: 53, atMs: 101 },
  { ...replacement, kind: 'exit', seq: 54, atMs: 1_201_000 },
];

test('preflight pins the component source bytes and the actual rc.2 dependency', () => {
  const status = preflight();
  assert.match(status.head, /^[a-f0-9]{40}$/);
  assert.equal(status.rc, '0.2.1-rc.2');
  assert.equal(status.interfaces.length, 7);
  assert.equal(new Set(status.interfaces.map((item) => item.sha256)).size, 7);
});

test('no live arguments means no operator driver or Guest command', () => {
  const cli = fileURLToPath(new URL('./run.mjs', import.meta.url));
  assert.throws(
    () => execFileSync(process.execPath, [cli, 'guest'], { stdio: 'pipe' }),
    (error) =>
      error.status === 2 &&
      error.stderr.toString().includes('STAGE_A_PREFLIGHT_REJECTED'),
  );
});

test('validates exact disposable ownership and release', () => {
  checkLease(lease, candidate, 'guest', 20_000, 0);
  verifyOwnership(
    { ...lease, syntheticAccount: true, sharedDev: false },
    lease,
  );
  assert.deepEqual(
    verifyCleanup(
      {
        runId: lease.runId,
        vmId: lease.vmId,
        vm: 'stopped',
        diskDetached: true,
        liveJobs: [],
        forwardedPorts: [],
      },
      lease,
    ).liveJobs,
    [],
  );
});

for (const [name, patch] of [
  ['shared Dev port', { origin: 'http://127.0.0.1:3311' }],
  ['remote origin', { origin: 'https://example.test:3260' }],
  ['credential-bearing URL', { origin: 'http://user:secret@127.0.0.1:3260' }],
  ['expired lease', { expiresAtMs: 30_000 }],
  ['wrong head', { candidate: 'b'.repeat(40) }],
  ['unknown driver digest', { driverSha256: '' }],
])
  test(`rejects ${name}`, () =>
    assert.throws(() =>
      checkLease({ ...lease, ...patch }, candidate, 'guest', 20_000, 0),
    ));

test('stops before fault injection on wrong ownership and rejects unknown cleanup', () => {
  assert.throws(() =>
    verifyOwnership(
      { ...lease, vmId: 'neighbor', syntheticAccount: true, sharedDev: false },
      lease,
    ),
  );
  const valid = {
    runId: lease.runId,
    vmId: lease.vmId,
    vm: 'absent',
    diskDetached: true,
    liveJobs: [],
    forwardedPorts: [],
  };
  for (const patch of [
    { vm: 'unknown' },
    { diskDetached: false },
    { liveJobs: ['old'] },
    { forwardedPorts: [1234] },
  ])
    assert.throws(() => verifyCleanup({ ...valid, ...patch }, lease));
});

test('accepts SIGKILL and reuses a numeric PID only after exact old birth exits', () => {
  assert.equal(hostTimeline(events, 51, scope).peak, 1);
});

for (const [name, index, patch] of [
  ['journal gap', 2, { seq: 54 }],
  ['foreign VM', 2, { vm: 'neighbor' }],
  ['old birth exit mismatch', 1, { birth: '10:3' }],
  ['different signal', 1, { signal: 'SIGTERM' }],
  ['time reversal', 2, { atMs: 10 }],
])
  test(`rejects ${name}`, () =>
    assert.throws(() =>
      hostTimeline(
        events.map((event, i) =>
          i === index ? { ...event, ...patch } : event,
        ),
        51,
        scope,
      ),
    ));

test('rejects overlapping launches even if later observations show only one Host', () => {
  assert.throws(
    () =>
      hostTimeline(
        [
          events[0],
          { ...events[2], seq: 52 },
          { ...events[1], seq: 53, atMs: 102 },
          events[3],
        ],
        51,
        scope,
      ),
    /multiple live/,
  );
});

test('reports nearest-rank percentiles and disjoint RSS and CPU measurements', () => {
  assert.deepEqual(distribution(Array.from({ length: 100 }, (_, i) => i + 1)), {
    n: 100,
    p50: 50,
    p95: 95,
    max: 100,
  });
  const samples = Array.from({ length: 12 }, (_, i) => ({
    atMs: i * 5000,
    jobId: 'one',
    generation: '1',
    vmMemoryBytes: guestBudgetBytes,
    liveDsh: 1,
    oomKills: 0,
    vmmRssBytes: 800_000_000,
    guestTotalBytes: guestBudgetBytes,
    guestUsedBytes: 300_000_000,
    dshRssBytes: 50_000_000,
    chromiumRssBytes: 100_000_000,
    vmmCpuNs: i * 1e9,
    guestCpuNs: i * 2e9,
    dshCpuNs: i * 3e9,
    chromiumCpuNs: i * 4e9,
  }));
  const result = resourceSummary(samples);
  assert.equal(result.bytes.vmmRssBytes.max, 800_000_000);
  assert.equal(result.cpuEquivalentCores.dshCpuNs.p95, 0.6);
  assert.throws(() => resourceSummary(samples.slice(1)), /insufficient/);
  for (const patch of [
    { vmMemoryBytes: guestBudgetBytes * 2 },
    { oomKills: 1 },
    { liveDsh: 2 },
    { guestUsedBytes: guestBudgetBytes + 1 },
    { vmmCpuNs: 1 },
  ]) {
    const changed = samples.map((sample, i) =>
      i === 11 ? { ...sample, ...patch } : sample,
    );
    assert.throws(() => resourceSummary(changed));
  }
});

test('idle stop requires 20 real minutes, canonical receipt and a detached disk', () => {
  const state = {
    observedIdleMs: idleMs,
    driverIdleMs: idleMs,
    stopId: 'stop',
    binding: 'lease',
    native: 'stopped',
    diskDetached: true,
    beforeBoundary: 'running',
  };
  verifyStop(state);
  for (const patch of [
    { observedIdleMs: idleMs - 1 },
    { driverIdleMs: idleMs - 1 },
    { beforeBoundary: 'stopped' },
    { native: 'unknown' },
    { diskDetached: false },
    { stopId: '' },
  ])
    assert.throws(() => verifyStop({ ...state, ...patch }));
});

const employee = {
  platform: 'linux',
  arch: 'arm64',
  uid: 200_001,
  actor: 'qa-one',
  ownDigest: hash('a'),
  sharedDigest: hash('b'),
  peerWrite: 'EACCES',
  sharedWrite: 'EROFS',
  privateDenied: Object.fromEntries(
    ['journal', 'credential', 'persona', 'memory'].map((name) => [
      name,
      { private: 'EACCES', backing: 'ENOENT' },
    ]),
  ),
};

test('Guest negative assertions reject invisible markers as substitutes for an authorized shared read', () => {
  verifyEmployeeProbe(employee, employee);
  for (const patch of [
    { arch: 'x64' },
    { uid: 0 },
    { peerWrite: 'allowed' },
    { sharedWrite: 'allowed' },
    { sharedDigest: '' },
    {
      privateDenied: {
        ...employee.privateDenied,
        memory: { private: 'allowed', backing: 'ENOENT' },
      },
    },
  ])
    assert.throws(() =>
      verifyEmployeeProbe({ ...employee, ...patch }, employee),
    );
});

const volumes = ['a', 'b'].map((name, i) => ({
  target: '/mnt/qa-a8-' + name,
  artifactSha256: hash(name),
  sourceId: 'dev-' + name,
  markerSha256: hash(i ? 'c' : 'd'),
  mountId: String(80 + i),
  device: '254:' + i,
  filesystem: 'ext4',
  savedReadonly: true,
  runningReadonly: true,
  guestReadonly: true,
  openForWrite: 'EROFS',
}));

test('dual ext4 rejects missing, extra, duplicate, stale, wrong backing and writable volumes', () => {
  verifyDisks(volumes, volumes);
  for (const actual of [
    [volumes[0]],
    [...volumes, volumes[0]],
    [volumes[0], volumes[0]],
    ...[
      { sourceId: 'replacement' },
      { markerSha256: hash('e') },
      { guestReadonly: false },
      { savedReadonly: false },
      { runningReadonly: false },
      { openForWrite: 'EACCES' },
    ].map((patch) => [volumes[0], { ...volumes[1], ...patch }]),
  ])
    assert.throws(() => verifyDisks(volumes, actual));
});

const archive = {
  state: 'new-open',
  oldGeneration: 3,
  newGeneration: 4,
  oldWriters: 0,
  oldSchedules: 0,
  archiveDigestBefore: hash('a'),
  archiveDigestAfter: hash('a'),
  archive: { path: '/owned/archive/g3', device: 1, inode: 22 },
  generationRoot: '/owned/current',
  catalogGenerations: { tasks: 4, sessions: 4, plans: 4 },
  catalogProbes: Object.fromEntries(
    ['tasks', 'sessions', 'plans'].map((name) => [
      name,
      { old: 'not_found', current: 'found' },
    ]),
  ),
  activeRoots: Object.fromEntries(
    [
      ['mounts', ['work', 'work/.allrice-host-private']],
      ['discovery', ['runtime/tasks', 'runtime/sessions']],
      ['scheduler', ['runtime/plans']],
    ].map(([key, entries]) => [
      key,
      entries.map((entry, i) => ({
        path: '/owned/current/' + entry,
        device: 1,
        inode: 50 + i,
        generation: 4,
      })),
    ]),
  ),
};

test('sealed-root exclusion covers discovery, mounts, scheduling, ancestry and inode alias', () => {
  verifyArchive(archive);
  for (const kind of ['mounts', 'discovery', 'scheduler']) {
    for (const patch of [
      { path: '/owned' },
      { path: '/owned/archive/g3/leaf' },
      { inode: 22 },
      { generation: 3 },
    ]) {
      const changed = structuredClone(archive);
      Object.assign(changed.activeRoots[kind][0], patch);
      assert.throws(() => verifyArchive(changed));
    }
  }
  assert.throws(() =>
    verifyArchive({ ...archive, archiveDigestAfter: hash('b') }),
  );
});

test('current checkout runs the existing archive and clear crash-recovery matrix', () => {
  const python = process.env.STAGE_A_PYTHON ?? 'python3';
  const raw = execFileSync(
    python,
    ['-B', 'scripts/4.1-cutover/rehearse.py', '--matrix'],
    { cwd: root, encoding: 'utf8', timeout: 60_000 },
  );
  const receipts = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(receipts.length >= 12);
  assert.ok(receipts.some(({ mode }) => mode === 'archive'));
  assert.ok(receipts.some(({ mode }) => mode === 'clear'));
  assert.ok(receipts.every(({ released }) => released === true));
});

test('parses macOS RSS and CPU units only for the exact owned process birth', () => {
  const line = '450 Mon Nov  9 06:52:28 2026       2416   1:02.25';
  const expected = { pid: 450, birth: 'Mon Nov 9 06:52:28 2026' };
  assert.deepEqual(parseM1Process(line, expected), {
    rssBytes: 2416 * 1024,
    cpuNs: 62_250_000_000,
  });
  assert.throws(() => parseM1Process(line, { ...expected, pid: 451 }));
  assert.throws(
    () =>
      parseM1Process(line, { ...expected, birth: 'Mon Nov 9 06:52:29 2026' }),
    /identity changed/,
  );
});

test('matrix requires all four evidence bundles from the same candidate and refuses a changed observation log', () => {
  const matrix = ['workbench-4', 'workbench-15', 'lifecycle', 'guest'].map(
    (scenario, index) => {
      const runId = 'fixture-' + index;
      const start = {
        event: 'start',
        kind: 'real-acceptance',
        candidate,
        scenario,
        runId,
      };
      const receipt = {
        runId,
        vmId: 'vm-' + index,
        vm: 'stopped',
        diskDetached: true,
        liveJobs: [],
        forwardedPorts: [],
      };
      const events = scenario.startsWith('workbench-')
        ? [
            ...['quiet', 'two-active'].map((mode) => ({
              event: 'workbench-summary',
              mode,
              selectedMs: { n: 100 },
              usableMs: { n: 100 },
            })),
            { event: 'host-journal' },
          ]
        : scenario === 'guest'
          ? [
              { event: 'employee-probe', index: 0 },
              { event: 'employee-probe', index: 1 },
              { event: 'sealed-volumes' },
              { event: 'archive-exclusion' },
            ]
          : [
              { event: 'recovery' },
              { event: 'physical-idle-stop' },
              { event: 'host-journal' },
            ];
      const observations =
        [start, ...events, { event: 'cleanup', ...receipt }]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n';
      return {
        observations,
        result: {
          candidate,
          scenario,
          runId,
          status: 'passed',
          release: receipt,
          observationsSha256: sha256(observations),
        },
      };
    },
  );
  assert.equal(collectMatrix(candidate, matrix).status, 'passed');
  assert.throws(() => collectMatrix(candidate, matrix.slice(1)));
  assert.throws(() =>
    collectMatrix(candidate, [...matrix.slice(1), matrix[1]]),
  );
  const changed = { ...matrix[0], observations: matrix[0].observations + '\n' };
  assert.throws(() => collectMatrix(candidate, [changed, ...matrix.slice(1)]));
  assert.throws(() => collectMatrix('b'.repeat(40), matrix));
});
