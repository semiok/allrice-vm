import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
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
  const readSession = vi.fn<
    Parameters<typeof createLinuxAccountGuest>[0]['authority']['readSession']
  >(async () => ({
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function mockNamespace(host: ReturnType<typeof writeFixture>['host']) {
  type Exit = Awaited<LinuxEmployeeExecution['done']>;
  const { promise: done, resolve: complete } = deferred<Exit>();
  const stdin = new PassThrough();
  const close = vi.fn(async () => {
    await done;
  });
  vi.mocked(createLinuxEmployeeIsolation).mockImplementationOnce(
    (authority) => ({
      binding: host,
      close,
      async start(operation, signal) {
        signal.addEventListener(
          'abort',
          () => complete({ code: null, signal: 'SIGKILL', revoked: true }),
          { once: true },
        );
        return {
          stdin,
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          done,
          assertCurrent: () => authority.assertCurrent(operation, signal),
          async cancelAndWait() {
            await done;
          },
        };
      },
    }),
  );
  return { complete, close };
}

async function writeToTerminal(terminal: LinuxEmployeeExecution) {
  await terminal.assertCurrent();
  await new Promise<void>((resolve, reject) => {
    terminal.stdin.write('pwd\n', (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

it(
  'keeps the same PTY writable through over 60 seconds of tool rounds and slow authority reads',
  { timeout: 90_000 },
  async () => {
    const f = writeFixture();
    const terminalNamespace = mockNamespace(f.host);
    const read = f.readSession.getMockImplementation()!;
    try {
      const terminal = await f.guest.run(f.session, { entry: 'pty' }, f.signal);
      await writeToTerminal(terminal);
      const start = performance.now();
      let timedOutReads = 0;
      for (let turn = 0; turn < 3; turn++) {
        const { promise: reading, resolve: started } = deferred<void>();
        const { promise: observed, resolve: settled } = deferred<void>();
        f.readSession.mockImplementationOnce(async (id, signal) => {
          started();
          try {
            await delay(1_350, undefined, { signal });
            return await read(id, signal);
          } catch (error) {
            expect(signal.reason).toMatchObject({ name: 'TimeoutError' });
            timedOutReads++;
            throw error;
          } finally {
            settled();
          }
        });
        await reading;
        const toolNamespace = mockNamespace(f.host);
        const tool = await f.guest.run(f.session, f.request, f.signal);
        await observed;
        await writeToTerminal(terminal);
        await delay(20_000);
        toolNamespace.complete({ code: 0, signal: null, revoked: false });
        await expect(tool.done).resolves.toMatchObject({ code: 0 });
        await writeToTerminal(terminal);
        expect(terminalNamespace.close).not.toHaveBeenCalled();
      }
      expect(performance.now() - start).toBeGreaterThan(60_000);
      expect(timedOutReads).toBe(3);
      await f.guest.close();
      await expect(terminal.done).resolves.toMatchObject({ revoked: true });
      expect(terminalNamespace.close).toHaveBeenCalled();
    } finally {
      await f.guest.close();
    }
  },
);

it.each([
  { failure: 'a definitive refusal', afterDeadline: false },
  {
    failure: 'an unrelated cancellation after the first deadline',
    afterDeadline: true,
  },
])(
  'retires the PTY without retry after $failure',
  { timeout: 10_000 },
  async ({ afterDeadline }) => {
    const f = writeFixture();
    mockNamespace(f.host);
    const denied = Error('ACCOUNT_GUEST_SESSION_DENIED');
    try {
      const terminal = await f.guest.run(f.session, { entry: 'pty' }, f.signal);
      const before = f.readSession.mock.calls.length;
      f.readSession.mockImplementation(async (...[, signal]) => {
        if (afterDeadline) {
          await delay(10_000, undefined, { signal }).catch(() => {
            throw Object.assign(
              new Error('Unrelated abort', { cause: denied }),
              {
                name: 'AbortError',
              },
            );
          });
        }
        throw denied;
      });
      await expect(terminal.done).resolves.toMatchObject({ revoked: true });
      expect(f.readSession).toHaveBeenCalledTimes(before + 1);
      await expect(writeToTerminal(terminal)).rejects.toThrow();
    } finally {
      await f.guest.close();
    }
  },
);

it(
  'cancels the second read at the original authority deadline and retires the PTY',
  { timeout: 10_000 },
  async () => {
    const f = writeFixture();
    mockNamespace(f.host);
    const firstDeadline = new AbortController();
    const totalDeadline = new AbortController();
    const deadline = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(totalDeadline.signal)
      .mockReturnValueOnce(firstDeadline.signal);
    const firstRead = deferred<AbortSignal>();
    const finalRead = deferred<AbortSignal>();
    const waitForDeadline =
      ({ resolve }: typeof firstRead) =>
      async (...[, signal]: Parameters<typeof f.readSession>) => {
        resolve(signal);
        await delay(10_000, undefined, { signal });
        throw Error('Expected an authority deadline');
      };
    try {
      const terminal = await f.guest.run(f.session, { entry: 'pty' }, f.signal);
      const before = f.readSession.mock.calls.length;
      f.readSession
        .mockImplementationOnce(waitForDeadline(firstRead))
        .mockImplementationOnce(waitForDeadline(finalRead));
      const first = await firstRead.promise;
      const singleReadTimeout = new DOMException(
        'First read expired',
        'TimeoutError',
      );
      firstDeadline.abort(singleReadTimeout);
      expect(first.reason).toBe(singleReadTimeout);
      const retry = await finalRead.promise;
      expect(retry.aborted).toBe(false);
      const totalTimeout = new DOMException(
        'Observation expired',
        'TimeoutError',
      );
      totalDeadline.abort(totalTimeout);
      expect(retry.reason).toBe(totalTimeout);
      await expect(terminal.done).resolves.toMatchObject({ revoked: true });
      expect(f.readSession).toHaveBeenCalledTimes(before + 2);
      expect(deadline.mock.calls).toEqual([[3_000], [1_000]]);
      await expect(writeToTerminal(terminal)).rejects.toThrow();
    } finally {
      deadline.mockRestore();
      await f.guest.close();
    }
  },
);
