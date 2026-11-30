import { randomUUID } from 'node:crypto';
import type { DEntryAccountHostKey } from '@allrice/contracts';
import type { PersonVmManagedJob } from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import { joinAccountHostJob } from './account-host-supervisor.js';

const scope: DEntryAccountHostKey = {
  organizationId: randomUUID(),
  personId: randomUUID(),
  vmId: randomUUID(),
  instanceId: randomUUID(),
  generation: randomUUID(),
  leaseEpoch: 7,
};

function job() {
  return {
    binding: scope,
    jobId: randomUUID(),
    wait: vi.fn<PersonVmManagedJob['wait']>().mockResolvedValue({
      exitCode: 137,
      timedOut: false,
    }),
    cancelAndWait: vi.fn<PersonVmManagedJob['cancelAndWait']>(),
  };
}

it('uses the original wait result after a Host is killed and never cancels a different job', async () => {
  const source = job();
  const signal = new AbortController().signal;
  await expect(joinAccountHostJob(scope, source, signal)).resolves.toEqual({
    kind: 'job-joined',
    host: scope,
    jobId: source.jobId,
    receiptId: source.jobId,
  });
  expect(source.wait).toHaveBeenCalledExactlyOnceWith(signal);
  expect(source.cancelAndWait).not.toHaveBeenCalled();
});

it('does not turn another VM epoch or a rejected wait into a stop receipt', async () => {
  const source = job();
  const signal = new AbortController().signal;
  await expect(
    joinAccountHostJob({ ...scope, leaseEpoch: 8 }, source, signal),
  ).rejects.toThrow('ACCOUNT_HOST_JOB_MISMATCH');
  expect(source.wait).not.toHaveBeenCalled();
  const lost = new Error('native wait unavailable');
  source.wait.mockRejectedValueOnce(lost);
  await expect(joinAccountHostJob(scope, source, signal)).rejects.toBe(lost);
});
