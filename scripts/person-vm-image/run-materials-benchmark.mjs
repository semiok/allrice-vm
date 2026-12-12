// Host-only acceptance. Never attach to an account VM or accept a saved mount report.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { MATERIALS_SCIENCE_PACK_MANIFEST_SHA256 } from '../../apps/worker/src/science/industry-pack-skills.ts';
import { materialsSciencePackRelease as pack } from '../../packages/contracts/src/science-pack.ts';
import {
  assertReadonlyArtifactInspection,
  assertReadonlyGuestMounts,
  createReadonlyVolumeResolver,
  readonlyArtifactMounts,
  READONLY_GUEST_MOUNT_PROBE,
} from '../../packages/person-vm/dist/readonly-artifact.js';

const [msb, root, probeDigest, imageRef, output] = process.argv.slice(2);
assert(
  msb &&
    isAbsolute(msb) &&
    root &&
    probeDigest &&
    imageRef &&
    output &&
    process.env.MSB_HOME,
  'Set an isolated MSB_HOME and supply absolute msb, artifact root, probe SHA-256, pinned image and new evidence directory',
);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifestBytes = readFileSync(
  join(repo, 'skills/industry/materials-phase1/pack-manifest.json'),
);
assert.equal(
  'sha256:' + sha(manifestBytes),
  MATERIALS_SCIENCE_PACK_MANIFEST_SHA256,
);
const manifest = JSON.parse(manifestBytes);
assert.equal(manifest.releaseDigest, pack.releaseDigest);
assert.deepEqual(
  manifest.vm.readOnlyVolumes.filter((v) => v.status === 'sealed'),
  pack.volumes.map(({ mountFlags, ...v }) => ({
    ...v,
    mode: mountFlags,
    status: 'sealed',
  })),
);
const active = new Set(pack.volumes.map((v) => v.artifactId));
const mounted = new Set(pack.volumes.map((v) => v.guestMount));
const profile = {
  imageRef,
  imageDigest: imageRef.split('@')[1],
  platform: 'linux/arm64',
  memoryMiB: pack.defaultMemoryTierMiB,
  readOnlyVolumes: pack.volumes.map(
    ({ artifactId, role, digest, guestMount }) => ({
      artifactId,
      role,
      digest,
      guestMount,
      kind: 'disk',
      format: 'raw',
      fsType: 'ext4',
      mode: 'ro',
    }),
  ),
};
const out = resolve(output);
mkdirSync(out, { mode: 0o700 });
const save = (file, data) =>
  writeFileSync(
    join(out, file),
    typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
const signal = new globalThis.AbortController().signal;
const verify = createReadonlyVolumeResolver(root, probeDigest);
const launch = await verify(profile, signal);
const mounts = readonlyArtifactMounts(undefined, undefined, undefined, launch);
for (const disk of launch.readOnlyVolumes) {
  assert.equal(
    statSync(disk.hostPath).size,
    pack.volumes.find((v) => v.artifactId === disk.artifactId).bytes,
  );
}
save('launch.json', launch);
const name = 'materials-qa-' + randomUUID();
const cli = (...args) =>
  execFileSync(msb, args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
const guest = (...args) =>
  cli('exec', name, '--no-stdin', '--no-tty', '--workdir', '/', '--', ...args);
async function attest(phase) {
  assert.deepEqual(await verify(profile, signal), launch);
  const inspection = JSON.parse(cli('inspect', name, '--format', 'json'));
  save(phase + '-inspect.json', inspection);
  assertReadonlyArtifactInspection(
    inspection,
    name,
    undefined,
    true,
    undefined,
    undefined,
    launch,
  );
  const proof = guest(
    READONLY_GUEST_MOUNT_PROBE,
    ...mounts.map((m) => m.guest),
  );
  save(phase + '-mounts.txt', proof);
  assertReadonlyGuestMounts(proof, mounts);
  const bootId = guest('/bin/cat', '/proc/sys/kernel/random/boot_id').trim();
  assert.ok(bootId && inspection.created_at);
  const identity = {
    name,
    createdAt: inspection.created_at,
    bootId,
    mountProofSha256: sha(proof),
  };
  save(phase + '-identity.json', identity);
  return identity;
}
function stage(source, destination, expected) {
  const digest = sha(readFileSync(source));
  if (expected) assert.equal('sha256:' + digest, expected);
  cli('cp', source, name + ':' + destination);
  assert.equal(guest('/usr/bin/sha256sum', destination).split(' ')[0], digest);
  return digest;
}
const args = mounts.flatMap((m) => {
  const flags = [
    'ro',
    ...['nodev', 'nosuid', 'noexec'].filter((k) => m.options[k]),
  ];
  return [
    '--mount-disk',
    m.host + ':' + m.guest + ':format=raw,fstype=ext4,' + flags.join(','),
  ];
});
const memory = profile.memoryMiB + 'M';
cli(
  'create',
  imageRef,
  '--name',
  name,
  '--memory',
  memory,
  '--max-memory',
  memory,
  '--cpus',
  '2',
  '--max-cpus',
  '2',
  '--pull',
  'never',
  '--net-default',
  'deny',
  '--workdir',
  '/',
  ...args,
);
try {
  const before = await attest('before');
  const script = 'scripts/run-materials-phase1-arm64-benchmarks.sh';
  guest('/bin/mkdir', '-p', '/tmp/scripts');
  const runnerSha256 = stage(join(repo, script), '/tmp/' + script);
  for (const skill of manifest.skills) {
    const path = skill.directory + '/scripts';
    guest('/bin/mkdir', '-p', '/tmp/' + path);
    const resource = skill.resources.find(
      (r) => r.path === 'scripts/benchmark.py',
    );
    stage(
      join(repo, path, 'benchmark.py'),
      '/tmp/' + path + '/benchmark.py',
      resource.checksum,
    );
  }
  const allowSkip = process.env.SKIP_UNMOUNTED_SOLVERS === '1';
  const log = guest(
    '/bin/bash',
    '-c',
    'INSIDE_LINUX_ARM64=1 SKIP_UNMOUNTED_SOLVERS="$1" /bin/bash "$2" /tmp/results > /tmp/checks.log 2>&1; rc=$?; cat /tmp/checks.log; exit "$rc"',
    'bench',
    allowSkip ? '1' : '0',
    '/tmp/' + script,
  );
  save('guest.log', log);
  const checked = [];
  const skipped = [];
  for (const skill of manifest.skills) {
    if (
      active.has(skill.requirements.envArtifactId) &&
      skill.requirements.refdataMounts.every((path) => mounted.has(path))
    ) {
      assert(log.split('\n').includes('CHECKED ' + skill.name), skill.name);
      checked.push(skill.name);
    } else {
      assert(
        allowSkip && log.includes('SKIP ' + skill.name + ' (pending:'),
        skill.name,
      );
      skipped.push(skill.name);
    }
  }
  guest('/bin/tar', 'czf', '/tmp/results.tar.gz', '-C', '/tmp/results', '.');
  cli('cp', name + ':/tmp/results.tar.gz', join(out, 'results.tar.gz'));
  const resultsSha256 = sha(readFileSync(join(out, 'results.tar.gz')));
  assert.equal(
    guest('/usr/bin/sha256sum', '/tmp/results.tar.gz').split(' ')[0],
    resultsSha256,
  );
  const after = await attest('after');
  assert.equal(after.bootId, before.bootId);
  assert.equal(after.createdAt, before.createdAt);
  save('receipt.json', {
    before,
    after,
    releaseDigest: pack.releaseDigest,
    manifestSha256: MATERIALS_SCIENCE_PACK_MANIFEST_SHA256,
    probeDigest,
    imageRef,
    volumes: pack.volumes,
    runnerSha256,
    resultsSha256,
    checked,
    skipped,
    xrd: 'GSAS-II import, real mineral peaks and synthetic SciPy profile fit only. No GSAS-II refinement.',
  });
  for (const skill of checked)
    console.log(
      'PASS',
      skill,
      skill === 'mat-xrd-phase-rietveld'
        ? '(GSAS-II import, real peaks, SciPy fixture only)'
        : '',
    );
  for (const skill of skipped) console.log('SKIP', skill, '(pending)');
} catch (error) {
  if (error.stdout) save('failed.log', error.stdout);
  try {
    guest('/bin/tar', 'czf', '/tmp/failed.tar.gz', '-C', '/tmp/results', '.');
    cli('cp', name + ':/tmp/failed.tar.gz', join(out, 'failed.tar.gz'));
  } catch {
    /* A preflight failure may have no numerical outputs. */
  }
  throw error;
} finally {
  cli('stop', name);
  cli('rm', name);
}
