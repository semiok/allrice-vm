import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export const idleMs = 20 * 60 * 1000;
export const guestBudgetBytes = 2 * 1024 ** 3;
export const privateMarkers = ['journal', 'credential', 'persona', 'memory'];
export const sha256 = (bytes) =>
  createHash('sha256').update(bytes).digest('hex');
export const id = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
export const digest = (value) =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function number(value, lower = 0) {
  assert.ok(
    Number.isFinite(value) && value >= lower,
    'invalid numeric observation',
  );
  return value;
}

export function distribution(values) {
  assert.ok(values.length > 0, 'missing observations');
  const sorted = values.map((value) => number(value)).sort((a, b) => a - b);
  const rank = (percentile) =>
    sorted[Math.ceil(sorted.length * percentile) - 1];
  return {
    n: sorted.length,
    p50: rank(0.5),
    p95: rank(0.95),
    max: sorted.at(-1),
  };
}

export function hostTimeline(events, startSeq, { vmId, first, last, phase }) {
  assert.ok(
    events.length > 0 && Number.isSafeInteger(startSeq) && startSeq > 0,
    'empty Host journal',
  );
  let sequence = startSeq - 1;
  let previousTime = 0;
  let peak = 0;
  const lives = new Map();
  const starts = [];
  let killed = false;
  for (const {
    seq,
    atMs,
    kind,
    jobId,
    generation,
    pid,
    birth,
    signal,
    vm,
  } of events) {
    assert.equal(seq, ++sequence, 'Host journal gap');
    assert.equal(vm, vmId, 'foreign VM in Host journal');
    assert.ok(
      id(jobId) &&
        id(generation) &&
        id(birth) &&
        Number.isSafeInteger(pid) &&
        pid > 0,
      'missing process birth or generation',
    );
    previousTime = number(atMs, previousTime);
    if (kind === 'spawn') {
      assert.ok(
        !starts.some(
          (event) =>
            event.jobId === jobId ||
            event.generation === generation ||
            (event.pid === pid && event.birth === birth),
        ),
        'reused Host generation or identity',
      );
      const identity = { jobId, generation, pid, birth };
      starts.push(identity);
      lives.set(jobId, identity);
      peak = Math.max(peak, lives.size);
      assert.equal(signal, undefined, 'unexpected spawn signal');
    } else {
      assert.equal(kind, 'exit', 'unknown Host journal event');
      assert.deepEqual(
        lives.get(jobId),
        { jobId, generation, pid, birth },
        'exit without an exact owned process',
      );
      lives.delete(jobId);
      if (jobId === first) killed = signal === 'SIGKILL';
    }
  }
  assert.equal(peak, 1, 'multiple live DSH Hosts');
  assert.equal(starts[0].jobId, first, 'wrong initial Host');
  assert.equal(starts.at(-1).jobId, last, 'wrong final Host');
  assert.equal(
    starts.length,
    phase === 'lifecycle' ? 2 : 1,
    'unexpected launches',
  );
  assert.deepEqual(
    [...lives.keys()],
    phase === 'lifecycle' ? [] : [last],
    'unexpected live Hosts',
  );
  if (phase === 'lifecycle')
    assert.equal(killed, true, 'SIGKILL did not reap the exact old process');
  return { peak, starts, lastSeq: sequence };
}

export function resourceSummary(samples) {
  assert.ok(samples.length >= 12, 'insufficient steady-state samples');
  const elapsed = samples.at(-1).atMs - samples[0].atMs;
  assert.ok(elapsed >= 55_000, 'insufficient steady-state duration');
  const keys = [
    'vmmRssBytes',
    'guestUsedBytes',
    'dshRssBytes',
    'chromiumRssBytes',
  ];
  const cpu = ['vmmCpuNs', 'guestCpuNs', 'dshCpuNs', 'chromiumCpuNs'];
  const { jobId, generation } = samples[0];
  for (const sample of samples) {
    assert.equal(
      sample.vmMemoryBytes,
      guestBudgetBytes,
      'VM memory configuration differs from 2 GiB',
    );
    assert.equal(sample.jobId, jobId, 'Host changed during steady state');
    assert.equal(
      sample.generation,
      generation,
      'Host generation changed during steady state',
    );
    assert.equal(
      sample.liveDsh,
      1,
      'steady state has multiple or zero DSH processes',
    );
    assert.ok(
      number(sample.guestTotalBytes, 1) <= guestBudgetBytes,
      'Guest total exceeds its budget',
    );
    assert.ok(
      number(sample.guestUsedBytes, 1) <= sample.guestTotalBytes,
      'Guest use exceeds reported total',
    );
    assert.equal(sample.oomKills, 0, 'Guest observed OOM kills');
    for (const key of keys) number(sample[key], 1);
    for (const key of cpu) number(sample[key]);
  }
  const cores = Object.fromEntries(cpu.map((key) => [key, []]));
  for (const [index, next] of samples.slice(1).entries()) {
    const prior = samples[index];
    const intervalNs = number(next.atMs - prior.atMs, 1) * 1e6;
    for (const key of cpu)
      cores[key].push(number(next[key] - prior[key]) / intervalNs);
  }
  return {
    elapsedMs: elapsed,
    bytes: Object.fromEntries(
      keys.map((key) => [
        key,
        distribution(samples.map((sample) => sample[key])),
      ]),
    ),
    cpuEquivalentCores: Object.fromEntries(
      cpu.map((key) => [key, distribution(cores[key])]),
    ),
  };
}

export function verifyStop({
  observedIdleMs,
  driverIdleMs,
  stopId,
  binding,
  native,
  diskDetached,
  beforeBoundary,
}) {
  assert.ok(id(stopId) && id(binding), 'missing canonical stop receipt');
  assert.equal(
    beforeBoundary,
    'running',
    'VM stopped before the idle boundary',
  );
  assert.ok(
    number(observedIdleMs) >= idleMs && number(driverIdleMs) >= idleMs,
    'stop was earlier than 20 real minutes',
  );
  assert.ok(
    native === 'stopped' || native === 'absent',
    'physical VM stop is unconfirmed',
  );
  assert.equal(diskDetached, true, 'work disk is still attached');
}

function below(parent, candidate) {
  return candidate === parent || candidate.startsWith(parent + '/');
}
function absolute(path) {
  return (
    typeof path === 'string' &&
    path.startsWith('/') &&
    path !== '/' &&
    posix.normalize(path) === path &&
    !path.endsWith('/')
  );
}
function identity(entry) {
  assert.ok(
    absolute(entry.path) &&
      id(String(entry.device)) &&
      id(String(entry.inode)) &&
      entry.device != null &&
      entry.inode != null,
    'unproven canonical root',
  );
  return `${entry.device}:${entry.inode}`;
}

export function verifyArchive({
  state,
  oldGeneration,
  newGeneration,
  archive,
  generationRoot,
  activeRoots,
  catalogGenerations,
  catalogProbes,
  oldWriters,
  oldSchedules,
  archiveDigestBefore,
  archiveDigestAfter,
}) {
  assert.equal(state, 'new-open', 'cutover writer was not opened');
  assert.ok(
    Number.isSafeInteger(oldGeneration) &&
      oldGeneration > 0 &&
      Number.isSafeInteger(newGeneration) &&
      newGeneration > oldGeneration,
    'bad cutover generation',
  );
  assert.equal(oldWriters, 0, 'retired generation still has writers');
  assert.equal(oldSchedules, 0, 'retired generation still has schedules');
  assert.ok(digest(archiveDigestBefore), 'missing archive inventory digest');
  assert.equal(
    archiveDigestAfter,
    archiveDigestBefore,
    'sealed archive changed',
  );
  const archiveIdentity = identity(archive);
  assert.ok(absolute(generationRoot), 'missing new generation root');
  for (const [category, required] of [
    ['mounts', ['work', 'work/.allrice-host-private']],
    ['discovery', ['runtime/tasks', 'runtime/sessions']],
    ['scheduler', ['runtime/plans']],
  ]) {
    const entries = activeRoots[category];
    assert.ok(
      Array.isArray(entries) && entries.length >= required.length,
      `missing ${category} inventory`,
    );
    assert.equal(
      new Set(entries.map(({ path }) => path)).size,
      entries.length,
      'duplicate active root',
    );
    for (const path of required)
      assert.ok(
        entries.some((root) => root.path === `${generationRoot}/${path}`),
        'new-generation root is absent from readback',
      );
    for (const entry of entries) {
      assert.notEqual(
        identity(entry),
        archiveIdentity,
        'archive inode alias in active namespace',
      );
      assert.ok(
        !below(entry.path, archive.path) && !below(archive.path, entry.path),
        'archive and active root overlap',
      );
      assert.equal(
        entry.generation,
        newGeneration,
        'old generation present in active root set',
      );
    }
  }
  for (const catalog of ['tasks', 'sessions', 'plans']) {
    assert.equal(
      catalogGenerations[catalog],
      newGeneration,
      'old generation in discovery catalog',
    );
    assert.equal(
      catalogProbes[catalog].old,
      'not_found',
      'archived fixture was discoverable or its state was unknown',
    );
    assert.equal(
      catalogProbes[catalog].current,
      'found',
      'new catalog health control failed',
    );
  }
}

export function verifyEmployeeProbe(observation, expected) {
  const {
    arch,
    platform,
    uid,
    actor,
    ownDigest,
    sharedDigest,
    privateDenied,
    peerWrite,
    sharedWrite,
  } = observation;
  assert.equal(platform, 'linux');
  assert.equal(arch, 'arm64');
  assert.equal(actor, expected.actor);
  assert.ok(
    Number.isSafeInteger(uid) && uid > 0 && uid === expected.uid,
    'probe bypassed the employee identity',
  );
  assert.equal(ownDigest, expected.ownDigest, 'own marker failed to roundtrip');
  assert.equal(
    sharedDigest,
    expected.sharedDigest,
    'shared marker unavailable',
  );
  assert.deepEqual(
    Object.keys(privateDenied).sort(),
    [...privateMarkers].sort(),
    'incomplete private marker coverage',
  );
  for (const tag of privateMarkers)
    for (const path of ['private', 'backing'])
      assert.ok(
        ['EACCES', 'EPERM', 'ENOENT'].includes(privateDenied[tag][path]),
        'employee read a private marker',
      );
  assert.ok(
    ['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(peerWrite),
    'employee could open a peer workspace for writing',
  );
  assert.ok(
    ['EROFS', 'EACCES', 'EPERM'].includes(sharedWrite),
    'employee could open shared output for writing',
  );
}

export function verifyDisks(expected, actual) {
  assert.equal(expected.length, 2, 'the matrix requires two ext4 volumes');
  assert.equal(actual.length, expected.length, 'unexpected or missing volume');
  for (const field of [
    'target',
    'artifactSha256',
    'sourceId',
    'mountId',
    'device',
  ])
    assert.equal(
      new Set(actual.map((disk) => disk[field])).size,
      2,
      `duplicate or unproven volume ${field}`,
    );
  for (const wanted of expected) {
    const disk = actual.find((row) => row.target === wanted.target);
    assert.ok(
      absolute(wanted.target) &&
        digest(wanted.artifactSha256) &&
        digest(wanted.markerSha256) &&
        id(wanted.sourceId),
      'incomplete sealed volume specification',
    );
    assert.ok(
      disk && id(disk.mountId) && id(disk.device),
      'missing live device or visible mount identity',
    );
    assert.equal(disk.filesystem, 'ext4');
    assert.equal(
      disk.artifactSha256,
      wanted.artifactSha256,
      'wrong host volume',
    );
    assert.equal(disk.sourceId, wanted.sourceId, 'wrong live device serial');
    assert.equal(
      disk.markerSha256,
      wanted.markerSha256,
      'wrong Guest volume contents',
    );
    assert.equal(disk.savedReadonly, true);
    assert.equal(disk.runningReadonly, true);
    assert.equal(disk.guestReadonly, true);
    assert.equal(disk.openForWrite, 'EROFS');
  }
}
