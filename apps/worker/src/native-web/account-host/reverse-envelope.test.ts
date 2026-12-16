import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import * as database from '@allrice/database';
import { afterEach, expect, it, vi } from 'vitest';
import { deferredPromptFact } from '../prompt-observation.js';
import { createAccountHostCapabilityHandler } from './capabilities.js';
import type { AccountHostNative } from './native.js';
import { createAccountHostReverseService } from './reverse-envelope.js';
import * as sessions from './sessions.js';
import type { AccountHostInput, Entry } from './state.js';
import type { AccountHostReverseCommand } from './wire.js';

afterEach(() => vi.restoreAllMocks());

it('reuses the exact reverse-request proof at ingress and rechecks it for publication', async () => {
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
    generation: randomUUID(),
  };
  const jobId = randomUUID();
  const id = randomUUID();
  const entry = {
    host,
    secret: 'a'.repeat(64),
    stop: new AbortController(),
    launch: {} as Entry['launch'],
    web: {} as Entry['web'],
    profiles: new Map(),
    job: { binding: host, jobId, wait: vi.fn(), cancelAndWait: vi.fn() },
  } satisfies Entry;
  const tx = {} as Parameters<
    Parameters<typeof database.withDatabaseShortRead>[1]
  >[0];
  vi.spyOn(database, 'getDatabase').mockReturnValue(
    {} as ReturnType<typeof database.getDatabase>,
  );
  vi.spyOn(database, 'withDatabaseShortRead').mockImplementation(
    (signal, read) => read(tx, signal),
  );
  const preset = {
    agentPreset: 'fixture-preset',
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const origin = vi.spyOn(sessions, 'currentOrigin').mockResolvedValue({
    binding: {
      ...host,
      nativeSessionId: id,
      parentNativeSessionId: null,
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      nativeWorkspaceId: randomUUID(),
      threadId: randomUUID(),
      cwd: '/work/fixture',
      preset,
    },
    preset: { ...preset, instructions: '' },
  });
  const assertExact = vi.fn(async () => {});
  const revoked = new database.DataAccessError('authorization_denied');
  const dispatch = vi.fn<Parameters<typeof createAccountHostReverseService>[2]>(
    async ({ verify }, _, signal) => {
      await verify(signal, true);
    },
  );
  const service = createAccountHostReverseService(
    new Map([[host.personId, entry]]),
    { assertExact } as unknown as AccountHostNative,
    dispatch,
  );
  const raw = new IncomingMessage(new Socket());
  raw.headers = { 'x-allrice-account-control': entry.secret };
  raw.push(
    JSON.stringify({
      command: 'read-ant-collab-grant',
      generation: host.generation,
      args: { id, forExecution: true },
    }),
  );
  raw.push(null);
  const signal = new AbortController().signal;
  try {
    const resolved = await service.resolve(raw, host, signal);
    try {
      await resolved.assertCurrent(signal);
      await resolved.assertCurrent(signal);
      expect(assertExact).toHaveBeenCalledExactlyOnceWith(
        entry,
        expect.any(AbortSignal),
        true,
        jobId,
        { transaction: tx },
      );
      expect(origin).toHaveBeenCalledExactlyOnceWith(
        entry,
        id,
        expect.any(AbortSignal),
        { transaction: tx },
      );
      assertExact.mockRejectedValueOnce(revoked);
      await expect(
        resolved.dispatch(new ServerResponse(raw), signal),
      ).rejects.toMatchObject({ code: 'DENIED' });
      expect(assertExact).toHaveBeenCalledTimes(2);
    } finally {
      await resolved.close?.();
    }
  } finally {
    raw.socket.destroy();
  }
});

it('reconciles the original unstarted attempt after the registration commit or before dispatch', async () => {
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
    generation: randomUUID(),
  };
  const jobId = randomUUID();
  const entry: Entry = {
    host,
    secret: 'a'.repeat(64),
    launch: {} as Entry['launch'],
    web: {} as Entry['web'],
    stop: new AbortController(),
    profiles: new Map(),
    job: { binding: host, jobId, wait: vi.fn(), cancelAndWait: vi.fn() },
  };
  const id = randomUUID();
  const lost = randomUUID();
  const other = randomUUID();
  const lostReply = Error('Registration COMMIT acknowledgement lost');
  const committing = deferredPromptFact<void>();
  const reconciling = deferredPromptFact<void>();
  const release = deferredPromptFact<void>();
  const ledger = new Map<string, boolean>();
  const transaction = {} as Parameters<typeof database.finishDEntryA2Write>[0];
  const preset = {
    agentPreset: 'fixture-preset',
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const current = vi.spyOn(sessions, 'currentOrigin').mockResolvedValue({
    binding: {
      organizationId: host.organizationId,
      personId: host.personId,
      vmId: host.vmId,
      workspaceId: randomUUID(),
      nativeWorkspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: id,
      parentNativeSessionId: null,
      cwd: '/work/fixture',
      preset,
    },
    preset,
  } as NonNullable<Awaited<ReturnType<typeof sessions.currentOrigin>>>);
  vi.spyOn(database, 'lockDEntryA2AttachmentOperation').mockResolvedValue();
  const register = vi
    .spyOn(database, 'recordDEntryA2Write')
    .mockImplementation(async (_tx, _host, _job, _binding, operationId) => {
      ledger.set(operationId, false);
      if (operationId === lost) {
        committing.resolve();
        await release.promise;
        throw lostReply;
      }
    });
  const finish = vi
    .spyOn(database, 'finishDEntryA2Write')
    .mockImplementation(async (_tx, _host, _job, _id, operationId) => {
      if (ledger.has(operationId)) ledger.set(operationId, true);
    });
  vi.spyOn(database, 'getDatabase').mockReturnValue({
    begin: (run: (tx: typeof transaction) => Promise<void>) => run(transaction),
  } as unknown as ReturnType<typeof database.getDatabase>);
  const input = {
    store: {
      withWriter: (
        _host: typeof host,
        run: (writer: { tx: typeof transaction }) => Promise<void>,
      ) => run({ tx: transaction }),
    },
  } as unknown as AccountHostInput;
  const native = {
    assertExact: vi.fn().mockResolvedValue(undefined),
  } as unknown as AccountHostNative;
  const entries = new Map([[host.personId, entry]]);
  const service = createAccountHostReverseService(
    entries,
    native,
    createAccountHostCapabilityHandler(
      input,
      { entries, uploads: new Map() },
      native,
      vi.fn(),
    ),
  );
  const signal = new AbortController().signal;
  async function send(
    args: Extract<
      AccountHostReverseCommand,
      {
        command: 'begin-tool-a2-write' | 'discard-tool-a2-write';
      }
    >,
  ) {
    const request = new IncomingMessage(new Socket());
    request.headers = { 'x-allrice-account-control': entry.secret };
    request.push(JSON.stringify(args));
    request.push(null);
    try {
      const resolved = await service.resolve(request, host, signal);
      await resolved.assertCurrent(signal);
      const response = new ServerResponse(request);
      const handled = resolved.dispatch(response, signal);
      if (
        args.command === 'discard-tool-a2-write' &&
        args.args.operationId === lost
      )
        reconciling.resolve();
      await handled;
      expect(response.writableEnded).toBe(true);
      return response.statusCode;
    } finally {
      request.socket.destroy();
    }
  }
  const begin = (operationId: string) =>
    send({
      command: 'begin-tool-a2-write',
      generation: host.generation,
      args: { id, operationId, issuedAt: Date.now() },
    });
  const discard = (operationId: string) =>
    send({
      command: 'discard-tool-a2-write',
      generation: host.generation,
      args: { id, operationId },
    });

  await expect(begin(other)).resolves.toBe(204);
  const late = expect(begin(lost)).rejects.toBe(lostReply);
  try {
    await committing.promise;
    const reads = current.mock.calls.length;
    const settling = discard(lost);
    await reconciling.promise;
    expect(finish).not.toHaveBeenCalled();
    release.resolve();
    await late;
    await expect(settling).resolves.toBe(204);
    expect(current).toHaveBeenCalledTimes(reads);
  } finally {
    release.resolve();
  }
  expect(finish).toHaveBeenCalledWith(
    transaction,
    host,
    jobId,
    id,
    lost,
    'possibly-committed',
  );
  expect(ledger.get(lost)).toBe(true);
  expect(ledger.get(other)).toBe(false);
  const early = randomUUID();
  await expect(discard(early)).resolves.toBe(204);
  await expect(begin(early)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  expect(register).toHaveBeenCalledTimes(2);
  expect(ledger.has(early)).toBe(false);
});

it.each(['watch-tool-grants', 'read-model'] as const)(
  'passes the %s authority deadline to a stalled PG checkout',
  async (command) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    const entry: Entry = {
      host,
      secret: 'a'.repeat(64),
      launch: {} as Entry['launch'],
      web: {} as Entry['web'],
      stop: new AbortController(),
      profiles: new Map(),
      job: {
        binding: host,
        jobId: randomUUID(),
        wait: vi.fn(),
        cancelAndWait: vi.fn(),
      },
    };
    const checkout = deferredPromptFact<AbortSignal>();
    vi.spyOn(database, 'getDatabase').mockReturnValue(
      {} as ReturnType<typeof database.getDatabase>,
    );
    const read = vi
      .spyOn(database, 'withDatabaseShortRead')
      .mockImplementation((checking) => {
        checkout.resolve(checking);
        return new Promise<never>((_, reject) => {
          checking.addEventListener('abort', () => reject(checking.reason), {
            once: true,
          });
        });
      });
    const assertExact = vi.fn<AccountHostNative['assertExact']>();
    const dispatch =
      vi.fn<Parameters<typeof createAccountHostReverseService>[2]>();
    const service = createAccountHostReverseService(
      new Map([[host.personId, entry]]),
      { assertExact },
      dispatch,
    );
    const raw = new IncomingMessage(new Socket());
    raw.headers = { 'x-allrice-account-control': entry.secret };
    raw.push(
      JSON.stringify({
        command,
        generation: host.generation,
        args: { id: randomUUID() },
      }),
    );
    raw.push(null);
    const outer = new AbortController();
    const request = service.resolve(raw, host, outer.signal);
    void request.catch(() => {});
    try {
      const checking = await checkout.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(checking.aborted).toBe(true);
      expect(outer.signal.aborted).toBe(false);
      await expect(request).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(read).toHaveBeenCalledOnce();
      expect(assertExact).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      outer.abort();
      await request.catch(() => {});
      raw.socket.destroy();
      vi.useRealTimers();
    }
  },
);
