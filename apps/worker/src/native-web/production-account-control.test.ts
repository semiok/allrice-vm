import { randomUUID } from 'node:crypto';
import type { DEntryAccountHostKey } from '@allrice/contracts';
import { PersonVmError } from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import { createProductionStageAAccountControl } from './production-account-control.js';

it.each([
  ['PROVIDER_FAILED', 'LEASE_CONFLICT'],
  ['TimeoutError', 'LEASE_CONFLICT'],
  ['CLEANUP_INCOMPLETE', 'CLEANUP_INCOMPLETE'],
  ['AUTHORIZATION_DENIED', 'AUTHORIZATION_DENIED'],
] as const)(
  'joins the exact retained Host recovery and classifies %s as %s',
  async (failure, expected) => {
    type Options = Parameters<typeof createProductionStageAAccountControl>[0];
    const { signal } = new AbortController();
    const host: DEntryAccountHostKey = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
    };
    const read = deferred<never>();
    const native = { openAccountWebGuest: vi.fn() };
    const account = createProductionStageAAccountControl({
      native,
      vmStore: { read: vi.fn() },
      store: { read: vi.fn() } as Options['store'],
      lifetime: signal,
      readEgress: vi.fn(),
      configuration: {
        publicOrigin: 'http://example.invalid/',
        cliPath: '/opt/dsh/bin.js',
        startupTimeoutMs: 5_000,
        terminalEnabled: true,
        cleanupTimeoutMs: 5_000,
        nativeMemoryEnabled: false,
      },
      prepareGuestModelAdapter: vi.fn(),
    });
    const { recoverRetained, reattachExisting } = account.control;
    if (!recoverRetained || !reattachExisting)
      throw Error('Missing account control operations');
    const jobId = randomUUID();
    const recovery = recoverRetained(host, jobId, signal, () => read.promise);
    const join = reattachExisting(host, jobId, signal);
    const recoveryCheck = expect(recovery).rejects.toMatchObject(
      failure === 'TimeoutError' ? { name: failure } : { code: failure },
    );
    const expectedJoin = expect(join).rejects.toMatchObject({ code: expected });
    try {
      await expect(
        reattachExisting(host, randomUUID(), signal),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    } finally {
      read.reject(
        failure === 'TimeoutError'
          ? new DOMException('', failure)
          : new PersonVmError(failure),
      );
      await Promise.all([recoveryCheck, expectedJoin]);
      await account.close();
    }
    expect(native.openAccountWebGuest).not.toHaveBeenCalled();
  },
);
