import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createLinuxAccountGuest } from './linux-account-guest.ts';

it('rejects Stage A access to peer artifacts before opening an employee execution view', async () => {
  const signal = new AbortController().signal;
  const readSession = vi.fn();
  const readCapabilityViews = vi.fn();
  const guest = createLinuxAccountGuest({
    binding: {
      personId: randomUUID(),
      organizationId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    },
    seal: { runtimeDigest: 'a'.repeat(64), bwrapSha256: 'b'.repeat(64) },
    authority: { readSession, readCapabilityViews },
    lifetime: signal,
  });
  await expect(
    guest.run(
      'native-session',
      {
        entry: 'native-search',
        view: 'shared',
        text: 'artifact',
      },
      signal,
    ),
  ).rejects.toThrow('ACCOUNT_GUEST_SESSION_DENIED');
  expect(readSession).not.toHaveBeenCalled();
  expect(readCapabilityViews).not.toHaveBeenCalled();
  await guest.close();
});
