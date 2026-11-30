import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import {
  digest,
  id,
  sha256,
  verifyArchive,
  verifyDisks,
  verifyEmployeeProbe,
} from './evidence.mjs';

const probe = new URL('./guest-probe.mjs', import.meta.url);

export async function guest({ lease, driver, signal, record }) {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  const hardware = execFileSync(
    '/usr/sbin/sysctl',
    ['-n', 'machdep.cpu.brand_string'],
    { encoding: 'utf8' },
  ).trim();
  assert.match(hardware, /^Apple M1(?: Pro| Max| Ultra)?$/);
  record('phase', { name: 'employee-isolation', hardware });
  const fixture = await driver.prepareGuest(signal);
  assert.equal(fixture.vmId, lease.vmId);
  assert.equal(fixture.hostPlatform, 'darwin');
  assert.equal(fixture.hostArch, 'arm64');
  assert.equal(fixture.hostHardware, hardware);
  assert.equal(fixture.employees.length, 2);
  assert.equal(new Set(fixture.employees.map(({ actor }) => actor)).size, 2);
  assert.equal(new Set(fixture.employees.map(({ uid }) => uid)).size, 2);
  assert.match(fixture.marker, /^qa-a8-[a-z0-9-]{1,80}$/);
  assert.equal(Object.keys(fixture.privateDigests).length, 4);
  for (const tag of ['journal', 'credential', 'persona', 'memory'])
    assert.ok(
      digest(fixture.privateDigests[tag]),
      'no privileged synthetic private marker proof',
    );
  const source = await readFile(probe, 'utf8');
  for (const [index, employee] of fixture.employees.entries()) {
    assert.ok(
      id(employee.actor) &&
        digest(employee.sharedDigest) &&
        digest(employee.beforeDigest),
    );
    const peer = fixture.employees[1 - index];
    const input = {
      actor: employee.actor,
      peer: peer.actor,
      marker: fixture.marker,
      publication: peer.publication,
    };
    const execution = await driver.employeeProbe(
      { code: source, input },
      signal,
    );
    assert.equal(execution.vmId, lease.vmId);
    assert.equal(execution.exitCode, 0);
    assert.equal(execution.entry, 'native-shell');
    assert.ok(
      id(execution.receipt),
      'missing actual employee shell execution receipt',
    );
    const parsed = JSON.parse(execution.stdout);
    assert.equal(
      parsed.digestBefore,
      employee.beforeDigest,
      'wrong synthetic writable root',
    );
    verifyEmployeeProbe(parsed, {
      actor: employee.actor,
      uid: employee.uid,
      sharedDigest: employee.sharedDigest,
      ownDigest: sha256(`stage-a:${fixture.marker}:${employee.actor}`),
    });
    record('employee-probe', {
      index,
      receipt: execution.receipt,
      uid: parsed.uid,
      arch: parsed.arch,
      privateDenied: Object.fromEntries(
        ['journal', 'credential', 'persona', 'memory'].map((tag) => [
          tag,
          {
            private: parsed.privateDenied[tag].private,
            backing: parsed.privateDenied[tag].backing,
          },
        ]),
      ),
      ownDigest: parsed.ownDigest,
      sharedDigest: parsed.sharedDigest,
      peerWrite: parsed.peerWrite,
      sharedWrite: parsed.sharedWrite,
    });
  }
  const after = await driver.readGuestFixtures(signal);
  assert.equal(after.vmId, lease.vmId);
  assert.deepEqual(
    after.privateDigests,
    fixture.privateDigests,
    'private sentinels changed',
  );
  assert.deepEqual(
    after.employeeDigests,
    fixture.employees.map((employee) => employee.beforeDigest),
    'peer root changed',
  );

  record('phase', { name: 'ext4-volumes' });
  const expected = fixture.volumes;
  assert.equal(expected.length, 2);
  const evidence = await driver.volumeProbe(
    { code: source, input: { targets: expected.map(({ target }) => target) } },
    signal,
  );
  assert.equal(evidence.vmId, lease.vmId);
  assert.equal(evidence.exitCode, 0);
  assert.ok(id(evidence.receipt), 'missing managed mount proof receipt');
  const actual = JSON.parse(evidence.stdout);
  assert.equal(actual.platform, 'linux');
  assert.equal(actual.arch, 'arm64');
  assert.equal(evidence.saved.length, 2);
  assert.equal(evidence.running.length, 2);
  const disks = actual.volumes.map((disk) => {
    const saved = evidence.saved.find((mount) => mount.target === disk.target);
    const running = evidence.running.find(
      (mount) => mount.target === disk.target,
    );
    assert.ok(saved && running, 'volume missing from a provider view');
    assert.equal(saved.artifactSha256, running.artifactSha256);
    assert.equal(saved.sourceId, running.sourceId);
    assert.equal(
      running.guestDevice,
      disk.device,
      'provider and Guest resolved to different block devices',
    );
    assert.equal(
      running.guestMountId,
      disk.mountId,
      'visible Guest mount differs from provider proof',
    );
    return {
      target: disk.target,
      mountId: disk.mountId,
      device: disk.device,
      filesystem: disk.filesystem,
      markerSha256: disk.markerSha256,
      openForWrite: disk.openForWrite,
      guestReadonly: disk.guestReadonly,
      artifactSha256: running.artifactSha256,
      sourceId: running.sourceId,
      savedReadonly: saved.readonly,
      runningReadonly: running.readonly,
    };
  });
  verifyDisks(expected, disks);
  record('sealed-volumes', { receipt: evidence.receipt, disks });

  record('phase', { name: 'archive-exclusion' });
  const cutover = await driver.readCutover(signal);
  assert.equal(cutover.vmId, lease.vmId);
  assert.ok(id(cutover.receipt), 'missing authentic cutover receipt');
  verifyArchive(cutover);
  record('archive-exclusion', {
    receipt: cutover.receipt,
    oldGeneration: cutover.oldGeneration,
    newGeneration: cutover.newGeneration,
    archiveDigest: cutover.archiveDigestAfter,
    verifiedRootCounts: Object.fromEntries(
      ['mounts', 'discovery', 'scheduler'].map((key) => [
        key,
        cutover.activeRoots[key].length,
      ]),
    ),
  });
}
