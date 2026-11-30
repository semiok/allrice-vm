import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { hostTimeline, id, idleMs, verifyStop } from './evidence.mjs';

export async function lifecycle({ lease, driver, signal, record }) {
  const original = await driver.currentHost(signal);
  assert.equal(original.version, '0.2.1-rc.2');
  assert.equal(original.vmId, lease.vmId);
  assert.ok(
    id(original.jobId) && id(original.generation) && id(original.birth),
  );
  record('phase', { name: 'sigkill-recovery' });
  const pending = await driver.armAcceptedExecution(original, signal);
  assert.equal(pending.generation, original.generation);
  assert.ok(
    id(pending.executionId) && id(pending.sessionId) && id(pending.inboxId),
  );
  const start = performance.now();
  // This operation may signal only the driver-owned Guest job with this exact identity.
  await driver.sigkillOwnedHost(original, signal);
  // Waiting must observe the supervisor. It must not cause an explicit reacquire.
  const replacement = await driver.awaitReplacement(original, signal);
  assert.equal(replacement.version, original.version);
  assert.notEqual(replacement.generation, original.generation);
  assert.notEqual(replacement.jobId, original.jobId);
  assert.equal(replacement.vmId, lease.vmId);
  const recovery = await driver.observeRecovery(pending, replacement, signal);
  assert.equal(recovery.oldWriterRejected, true);
  assert.equal(recovery.executionId, pending.executionId);
  assert.equal(recovery.sessionId, pending.sessionId);
  assert.equal(recovery.inboxId, pending.inboxId);
  assert.equal(recovery.generation, replacement.generation);
  assert.equal(recovery.freshPromptCount, 0);
  record('recovery', {
    originalGeneration: original.generation,
    replacementGeneration: replacement.generation,
    automaticMs: performance.now() - start,
    freshPromptCount: recovery.freshPromptCount,
  });

  // An actual test activity edge resets the production idle clock. Thereafter
  // the driver only reads the runtime state and does not hit a wake endpoint.
  record('phase', { name: 'wall-clock-idle' });
  const issued = performance.now();
  const idle = await driver.beginIdleObservation(replacement, signal);
  assert.equal(idle.active, 0);
  assert.ok(id(idle.binding));
  const idleBegan = idle.observedAtMs;
  assert.ok(
    idleBegan >= issued && idleBegan <= performance.now(),
    'unproven monotonic idle edge',
  );
  const before = idleBegan + idleMs - 1000;
  let elapsedMs;
  do {
    const wait = Math.max(0, Math.min(60_000, before - performance.now()));
    await delay(wait, undefined, { signal });
    const sample = await driver.readPhysicalState(idle.binding, signal);
    elapsedMs = performance.now() - idleBegan;
    assert.equal(sample.binding, idle.binding);
    assert.ok(
      elapsedMs < idleMs,
      '19:59 observation missed its wall-clock window',
    );
    assert.equal(
      sample.native,
      'running',
      'physically stopped before 20 minutes',
    );
    record('idle-observation', { elapsedMs, native: sample.native });
  } while (elapsedMs < idleMs - 1000);
  const stopped = await driver.awaitIdleStop(idle.binding, signal);
  assert.equal(stopped.binding, idle.binding);
  const receipt = {
    observedIdleMs: performance.now() - idleBegan,
    driverIdleMs: stopped.idleMs,
    stopId: stopped.stopId,
    binding: stopped.binding,
    native: stopped.native,
    diskDetached: stopped.diskDetached,
    beforeBoundary: 'running',
  };
  verifyStop(receipt);
  record('physical-idle-stop', receipt);
  const journal = await driver.hostJournal(signal);
  assert.equal(journal.complete, true, 'truncated process-owner event journal');
  const hosts = hostTimeline(journal.events, journal.startSeq, {
    vmId: lease.vmId,
    first: original.jobId,
    last: replacement.jobId,
    phase: 'lifecycle',
  });
  for (const [index, expected] of [original, replacement].entries()) {
    const { jobId, generation, pid, birth } = expected;
    assert.deepEqual(hosts.starts[index], { jobId, generation, pid, birth });
  }
  record('host-journal', hosts);
}
