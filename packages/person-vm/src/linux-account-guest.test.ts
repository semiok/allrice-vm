import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { expect, it, vi } from 'vitest';
import { createLinuxAccountGuest } from './linux-account-guest.ts';
import {
  createLinuxEmployeeIsolation,
  type LinuxEmployeeExecution,
} from './linux-employee-isolation.ts';
import { enrolledLinuxAccountEmployeeIds } from './linux-employee-layout.ts';

vi.mock('./linux-employee-isolation.ts', { spy: true });
vi.mock('./linux-employee-layout.ts', { spy: true });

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

function writeFixture(peers: string[] = []) {
  const lifetime = new AbortController().signal;
  const host = {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
  };
  const employeeId = randomUUID();
  const binding = {
    personId: host.personId,
    organizationId: host.organizationId,
    vmId: host.vmId,
    employeeInstanceId: employeeId,
    nativeSessionId: randomUUID(),
    parentNativeSessionId: null,
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    cwd: '/work/employees/' + employeeId,
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: 'fixture',
    },
  } satisfies DEntryEmployeeSessionBinding;
  const readSession = vi.fn(async () => ({
    binding,
    revoked: lifetime,
    peerEmployeeIds: [...peers],
  }));
  const guest = createLinuxAccountGuest({
    binding: host,
    seal: { runtimeDigest: 'a'.repeat(64), bwrapSha256: 'b'.repeat(64) },
    authority: { readSession, readCapabilityViews: async () => [] },
    lifetime,
  });
  return {
    guest,
    host,
    signal: lifetime,
    session: binding.nativeSessionId,
    request: { entry: 'shell', command: 'true' } as const,
    readSession,
  };
}

it('attests a writable admission aborted before constructing an A2 worker', async () => {
  const h = writeFixture();
  const joined = vi.fn(async () => {});
  const revoked = Error('Pending employee freeze');
  await expect(
    h.guest.run(h.session, h.request, AbortSignal.abort(revoked), joined),
  ).rejects.toBe(revoked);
  expect(h.readSession).not.toHaveBeenCalled();
  expect(joined).toHaveBeenCalledOnce();
  await h.guest.close();
});

it.each([true, false])(
  'requires the actual A2 close result to attest a rejected startup (close confirmed %s)',
  async (confirmed) => {
    const h = writeFixture();
    const joined = vi.fn(async () => {});
    const admission = Error('Authority lost after startup');
    const unjoined = Error('Namespace cleanup unknown');
    const start = vi.fn(async () => {
      throw admission;
    });
    const close = vi.fn(async () => {
      if (!confirmed) throw unjoined;
    });
    vi.mocked(createLinuxEmployeeIsolation).mockReturnValueOnce({
      binding: h.host,
      start,
      close,
    });
    const result = h.guest.run(h.session, h.request, h.signal, joined);
    if (confirmed) {
      await expect(result).rejects.toBe(admission);
      expect(joined).toHaveBeenCalledOnce();
      expect(close.mock.invocationCallOrder[0]).toBeLessThan(
        joined.mock.invocationCallOrder[0]!,
      );
      await h.guest.close();
    } else {
      await expect(result).rejects.toMatchObject({
        errors: [admission, unjoined],
      });
      expect(joined).not.toHaveBeenCalled();
      await expect(h.guest.close()).rejects.toMatchObject({
        errors: [unjoined],
      });
    }
  },
);

it('retires the actual namespace when a mounted peer leaves current authority', async () => {
  const peer = randomUUID();
  const unauthorized = randomUUID();
  const peers = [peer, unauthorized];
  const f = writeFixture(peers);
  vi.mocked(enrolledLinuxAccountEmployeeIds).mockReturnValueOnce([peer]);
  type Exit = Awaited<LinuxEmployeeExecution['done']>;
  let complete!: (exit: Exit) => void;
  const done = new Promise<Exit>((resolve) => {
    complete = resolve;
  });
  const closing = vi.fn(async () => {});
  vi.mocked(createLinuxEmployeeIsolation).mockImplementationOnce(
    ({ revoked, peerEmployeeIds }) => {
      expect(peerEmployeeIds).toEqual([peer]);
      const start = vi.fn(async () => {
        revoked.addEventListener(
          'abort',
          () => {
            complete({ code: null, signal: 'SIGKILL', revoked: true });
          },
          { once: true },
        );
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          done,
          async assertCurrent() {
            revoked.throwIfAborted();
          },
          async cancelAndWait() {
            await done;
          },
        };
      });
      return { binding: f.host, close: closing, start };
    },
  );
  try {
    const active = await f.guest.run(f.session, f.request, f.signal);
    expect(f.readSession).toHaveBeenCalledWith(f.session, expect.anything(), [
      peer,
    ]);
    peers.splice(0, 1);
    await expect(active.done).resolves.toMatchObject({
      revoked: true,
      signal: 'SIGKILL',
    });
    expect(closing).toHaveBeenCalledOnce();
  } finally {
    await f.guest.close();
  }
});
