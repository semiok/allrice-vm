// Host-only acceptance. Never attach to an account VM or accept a saved mount report.
import assert from 'node:assert/strict';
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

import {
  benchmarkCommand,
  benchmarkEnvironment,
  benchmarkPlan,
  runBenchmarkVm,
} from './materials-benchmark-qa.mjs';
const [msb, qaHome, root, probeDigest, imageRef, output] =
  process.argv.slice(2);
assert(
  msb &&
    isAbsolute(msb) &&
    root &&
    probeDigest &&
    imageRef &&
    output &&
    qaHome &&
    isAbsolute(qaHome),
  'Supply absolute msb, isolated QA home, artifact root, probe SHA-256, pinned image and new evidence directory',
);
const env = benchmarkEnvironment(qaHome);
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
const verify = createReadonlyVolumeResolver(root, probeDigest);
const launch = await verify(profile, globalThis.AbortSignal.timeout(180_000));
const mounts = readonlyArtifactMounts(undefined, undefined, undefined, launch);
for (const disk of launch.readOnlyVolumes) {
  assert.equal(
    statSync(disk.hostPath).size,
    pack.volumes.find((v) => v.artifactId === disk.artifactId).bytes,
  );
}
save('launch.json', launch);
const { selected, skipped } = benchmarkPlan(
  manifest,
  launch,
  process.env.SKIP_UNMOUNTED_SOLVERS === '1',
);
const checked = selected.map((skill) => skill.name);
save('plan.json', { checked, skipped });
const name = 'materials-qa-' + randomUUID();
const execute = (signal, ...args) =>
  benchmarkCommand(msb, env, signal, ...args);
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
const result = await runBenchmarkVm(
  { name, imageRef, cli: execute, save },
  [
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
  ],
  async (createdAt, signal) => {
    const cli = (...args) => execute(signal, ...args);
    const guest = (...args) =>
      cli(
        'exec',
        name,
        '--no-stdin',
        '--no-tty',
        '--workdir',
        '/',
        '--',
        ...args,
      );
    async function attest(phase) {
      assert.deepEqual(await verify(profile, signal), launch);
      const inspection = JSON.parse(
        await cli('inspect', name, '--format', 'json'),
      );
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
      const proof = await guest(
        READONLY_GUEST_MOUNT_PROBE,
        ...mounts.map((m) => m.guest),
      );
      save(phase + '-mounts.txt', proof);
      assertReadonlyGuestMounts(proof, mounts);
      const bootId = (
        await guest('/bin/cat', '/proc/sys/kernel/random/boot_id')
      ).trim();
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
    async function stage(source, destination, expected) {
      const digest = sha(readFileSync(source));
      if (expected) assert.equal('sha256:' + digest, expected);
      await cli('cp', source, name + ':' + destination);
      assert.equal(
        (await guest('/usr/bin/sha256sum', destination)).split(' ')[0],
        digest,
      );
      return digest;
    }

    try {
      const before = await attest('before');
      assert.equal(before.createdAt, createdAt);
      const script = 'scripts/run-materials-phase1-arm64-benchmarks.sh';
      await guest('/bin/mkdir', '-p', '/tmp/scripts');
      const runnerSha256 = await stage(join(repo, script), '/tmp/' + script);
      for (const skill of selected) {
        const path = skill.directory + '/scripts';
        await guest('/bin/mkdir', '-p', '/tmp/' + path);
        const resource = skill.resources.find(
          (r) => r.path === 'scripts/benchmark.py',
        );
        await stage(
          join(repo, path, 'benchmark.py'),
          '/tmp/' + path + '/benchmark.py',
          resource.checksum,
        );
      }
      const log = await guest(
        '/bin/bash',
        '-c',
        'INSIDE_LINUX_ARM64=1 /bin/bash "$@" > /tmp/checks.log 2>&1; rc=$?; cat /tmp/checks.log; exit "$rc"',
        'bench',
        '/tmp/' + script,
        '/tmp/results',
        ...checked,
      );
      save('guest.log', log);
      assert.deepEqual(
        log.split('\n').filter((line) => line.startsWith('CHECKED ')),
        checked.map((skill) => 'CHECKED ' + skill),
      );
      await guest(
        '/bin/tar',
        'czf',
        '/tmp/results.tar.gz',
        '-C',
        '/tmp/results',
        '.',
      );
      await cli(
        'cp',
        name + ':/tmp/results.tar.gz',
        join(out, 'results.tar.gz'),
      );
      const resultsSha256 = sha(readFileSync(join(out, 'results.tar.gz')));
      assert.equal(
        (await guest('/usr/bin/sha256sum', '/tmp/results.tar.gz')).split(
          ' ',
        )[0],
        resultsSha256,
      );
      const after = await attest('after');
      assert.equal(after.bootId, before.bootId);
      assert.equal(after.createdAt, before.createdAt);
      return {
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
      };
    } catch (error) {
      try {
        if (error.stdout) save('failed.log', error.stdout);
        await guest(
          '/bin/tar',
          'czf',
          '/tmp/failed.tar.gz',
          '-C',
          '/tmp/results',
          '.',
        );
        await cli(
          'cp',
          name + ':/tmp/failed.tar.gz',
          join(out, 'failed.tar.gz'),
        );
      } catch {
        /* A preflight failure may have no numerical outputs. */
      }
      throw error;
    }
  },
);
save('receipt.json', result);

for (const skill of checked)
  console.log(
    'PASS',
    skill,
    skill === 'mat-xrd-phase-rietveld'
      ? '(GSAS-II import, real peaks, SciPy fixture only)'
      : '',
  );
for (const skill of skipped) console.log('SKIP', skill, '(pending)');
