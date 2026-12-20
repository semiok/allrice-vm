import { randomUUID } from 'node:crypto';
import * as database from '@allrice/database';
import { describe, expect, it, vi } from 'vitest';
import {
  createAccountTaskRuntime,
  nextTeamReturnRetry,
  promptAcceptanceRpcResult,
} from './account-task-runtime.js';
import { waitForAccountInboxReply } from './account-host/tasks.js';
import { deferredPromptFact } from './prompt-observation.js';

it('returns the exact durable receipt while the original inbox reply is parked', async () => {
  vi.useFakeTimers();
  const sent = deferredPromptFact<void>();
  const reply = deferredPromptFact<void>();
  const now = new AbortController();
  const receipt = {
    executionId: 'original',
    receiptId: 'original-message',
    cursor: 4,
  };
  const read = vi.fn(async () => receipt);
  let inserted = false;
  try {
    const pending = waitForAccountInboxReply(
      reply.promise,
      sent.promise,
      () => inserted,
      read,
      now.signal,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(read).not.toHaveBeenCalled();
    sent.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).not.toHaveBeenCalled();
    inserted = true;
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toBe(receipt);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    now.abort();
    reply.resolve();
    vi.useRealTimers();
  }
});

it('requires durable proof or the original inbox reply after an insertion notification', async () => {
  const reply = deferredPromptFact<void>();
  const checked = deferredPromptFact<void>();
  const failure = Error('original reply unavailable');
  const pending = waitForAccountInboxReply(
    reply.promise,
    Promise.resolve(),
    () => true,
    async () => {
      checked.resolve();
      return null;
    },
    AbortSignal.timeout(1_000),
  );
  const settled = vi.fn();
  void pending.then(settled, settled);
  await checked.promise;
  expect(settled).not.toHaveBeenCalled();
  reply.reject(failure);
  await expect(pending).rejects.toBe(failure);
});

it('joins the original write transaction before probing or accepting a native reply', async () => {
  const joined = deferredPromptFact<void>();
  const read = vi.fn(async () => ({ cursor: 4 }));
  const pending = waitForAccountInboxReply(
    Promise.resolve(),
    joined.promise,
    () => true,
    read,
    AbortSignal.timeout(1_000),
  );
  const ended = vi.fn();
  void pending.then(ended, ended);
  await Promise.resolve();
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  expect(ended).not.toHaveBeenCalled();
  joined.resolve();
  await expect(pending).resolves.toBeUndefined();
});

it('returns a committed pending ticket in five seconds and polls it without another intake', async () => {
  vi.useFakeTimers();
  const host = {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const nativeSessionId = randomUUID();
  const requestId = randomUUID();
  const taskId = randomUUID();
  const enqueuePrompt = vi.fn(async () => ({ id: taskId }));
  const readPromptAcceptance = vi.fn(async () => ({
    state: 'queued',
    nativeAccepted: false,
    taskId,
  }));
  vi.spyOn(database, 'getDatabase').mockReturnValue(
    {} as ReturnType<typeof database.getDatabase>,
  );
  vi.spyOn(database, 'createDEntryTaskQueue').mockReturnValue({
    enqueuePrompt,
    readPromptAcceptance,
    readDispatchHint: async () => ({
      recover: false,
      dispatch: false,
      retryAfterMs: null,
    }),
    hasActiveAttemptHint: async () => false,
    readWaitingPromptIds: async () => new Set([taskId]),
  } as unknown as ReturnType<typeof database.createDEntryTaskQueue>);
  vi.spyOn(database, 'subscribeDEntryTaskWakeups').mockReturnValue(
    async () => {},
  );
  const stop = new AbortController();
  const binding = { ...host, nativeSessionId, parentNativeSessionId: null };
  const runtime = createAccountTaskRuntime({
    host,
    lifetime: stop.signal,
    store: {},
    ports: { sessionNative: {} },
    businessProof: {},
    authorizePrompt: async () => binding,
  } as unknown as Parameters<typeof createAccountTaskRuntime>[0]);
  const context = {
    actor: { type: 'user' as const, id: host.personId },
    organizationId: host.organizationId,
    workspaceId: randomUUID(),
    sessionId: randomUUID(),
    requestId,
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
  const envelope = (request: object) =>
    JSON.stringify({
      type: 'client-request',
      method: 'session/prompt',
      rpcId: 'rpc',
      payload: { args: { request } },
    });
  try {
    const submitted = runtime.prompt(
      context,
      envelope({
        sessionId: nativeSessionId,
        requestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'queued input' }],
      }),
      stop.signal,
    );
    const settled = vi.fn();
    void submitted.then(settled, settled);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    expect(enqueuePrompt).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.objectContaining({ nativeSessionId }),
      expect.objectContaining({ requestId }),
      expect.any(AbortSignal),
      undefined,
      { guardFirstPrompt: true },
    );
    await vi.advanceTimersByTimeAsync(1);
    const pending = await submitted;
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ taskId, requestId });
    expect(readPromptAcceptance).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.objectContaining({ nativeSessionId }),
      taskId,
      requestId,
      expect.any(AbortSignal),
    );
    readPromptAcceptance.mockResolvedValue({
      state: 'running',
      nativeAccepted: true,
      taskId,
    });
    readPromptAcceptance.mockResolvedValueOnce({
      state: 'queued',
      nativeAccepted: false,
      taskId,
    });
    const discovered = await runtime.prompt(
      context,
      envelope({ sessionId: nativeSessionId, requestId }),
      stop.signal,
      { lookup: {} },
    );
    expect(await discovered.json()).toMatchObject({
      result: { value: { accepted: true } },
    });
    expect(readPromptAcceptance).toHaveBeenNthCalledWith(
      2,
      context,
      expect.objectContaining({ nativeSessionId }),
      undefined,
      requestId,
      expect.any(AbortSignal),
    );
    expect(readPromptAcceptance).toHaveBeenNthCalledWith(
      3,
      context,
      expect.objectContaining({ nativeSessionId }),
      taskId,
      requestId,
      expect.any(AbortSignal),
    );
    const receipt = await runtime.prompt(
      context,
      envelope({ sessionId: nativeSessionId, requestId }),
      stop.signal,
      { lookup: { taskId } },
    );
    expect(await receipt.json()).toEqual({
      type: 'server-response',
      rpcId: 'rpc',
      result: { ok: true, value: { accepted: true } },
    });
    expect(readPromptAcceptance).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({ nativeSessionId }),
      taskId,
      requestId,
      expect.any(AbortSignal),
    );
    expect(enqueuePrompt).toHaveBeenCalledOnce();
  } finally {
    await runtime.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

describe('promptAcceptanceRpcResult', () => {
  it('returns accepted success once native acceptance is recorded', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: true, state: 'running' }),
    ).toEqual({
      ok: true,
      value: { accepted: true },
    });
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: true, state: 'cancelled' }),
    ).toEqual({
      ok: true,
      value: { accepted: true },
    });
  });

  it('distinguishes user-cancelled queued tasks from uncertain and failed states', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'cancelled' }),
    ).toEqual({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });
  });

  it.each(['failed'] as const)(
    'preserves gateway/unavailable failure semantics for %s tasks',
    (state) => {
      expect(
        promptAcceptanceRpcResult({ nativeAccepted: false, state }),
      ).toEqual({
        ok: false,
        error: {
          code: 'gateway/unavailable',
          message: 'ENTRY_ACTION_UNAVAILABLE',
          details: {},
        },
      });
    },
  );

  it('keeps waiting while a task is still queued or running without native acceptance', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'queued' }),
    ).toBeUndefined();
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'running' }),
    ).toBeUndefined();
  });

  it.each(['failed', 'cancelled'] as const)(
    'reports definite non-acceptance for first-prompt draft recovery when %s',
    (state) => {
      expect(
        promptAcceptanceRpcResult({
          nativeAccepted: false,
          nativeNotAccepted: true,
          state,
        }),
      ).toEqual({
        ok: false,
        error: {
          code: 'gateway/unavailable',
          message: 'ENTRY_PROMPT_NOT_ACCEPTED',
          details: {},
        },
      });
    },
  );

  it('keeps an unknown native offer tied to its original task and request', () => {
    const locator = { taskId: randomUUID(), requestId: randomUUID() };
    expect(
      promptAcceptanceRpcResult(
        { nativeAccepted: false, state: 'uncertain' },
        locator,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'gateway/unavailable',
        message: expect.stringContaining('核对运行状态'),
        details: { ...locator, state: 'uncertain' },
      },
    });
  });
});

it('backs off repeated Team return failures with a two-minute ceiling', () => {
  let previous = 0;
  expect(
    Array.from({ length: 8 }, () => (previous = nextTeamReturnRetry(previous))),
  ).toEqual([4_000, 8_000, 16_000, 32_000, 64_000, 120_000, 120_000, 120_000]);
});

it('skips backed-off Team reports on unrelated wakes and retries on a matching task or authority change', async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
  });
  const host = {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const memberId = randomUUID();
  const delivery = {
    runId: randomUUID(),
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    loginSessionId: randomUUID(),
    members: [{ id: memberId }],
  } as database.DEntryTeamReturn;
  const resolveTeamReturn = vi.fn(async () => {
    throw Error('fixture result unavailable');
  });
  const read = vi
    .spyOn(database, 'readDEntryTeamReturns')
    .mockImplementation(
      (_sql, _host, _run, scan) =>
        Promise.resolve(
          scan?.deferredRunIds?.includes(delivery.runId) ? [] : [delivery],
        ) as unknown as ReturnType<typeof database.readDEntryTeamReturns>,
    );
  vi.spyOn(database, 'getDatabase').mockReturnValue(
    {} as ReturnType<typeof database.getDatabase>,
  );
  vi.spyOn(database, 'createDEntryTaskQueue').mockReturnValue({
    readDispatchHint: async () => ({
      recover: false,
      dispatch: false,
      retryAfterMs: null,
    }),
    hasActiveAttemptHint: async () => false,
  } as unknown as ReturnType<typeof database.createDEntryTaskQueue>);
  const feed = vi
    .spyOn(database, 'subscribeDEntryTaskWakeups')
    .mockReturnValue(async () => {});
  const authority = vi
    .spyOn(database, 'subscribeDEntryScopedChanges')
    .mockResolvedValue({ close: vi.fn(), throughCommit: vi.fn() });
  vi.spyOn(database, 'withDatabaseShortReadProjection').mockImplementation(
    async (_signal, query) =>
      query({} as Parameters<typeof database.readDEntryTeamReturns>[0]),
  );
  const runtime = createAccountTaskRuntime({
    host,
    lifetime: new AbortController().signal,
    store: {},
    ports: { sessionNative: {} },
    businessProof: {},
    resolveTeamReturn,
  } as unknown as Parameters<typeof createAccountTaskRuntime>[0]);
  try {
    await vi.advanceTimersByTimeAsync(3_999);
    expect(resolveTeamReturn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(resolveTeamReturn).toHaveBeenCalledTimes(2);
    const { receive } = feed.mock.calls[0]![1];
    receive({ kind: 'settled', personId: host.personId, taskId: randomUUID() });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveTeamReturn).toHaveBeenCalledTimes(2);
    expect(read.mock.lastCall?.[3]?.deferredRunIds).toContain(delivery.runId);
    receive({ kind: 'settled', personId: host.personId, taskId: memberId });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveTeamReturn).toHaveBeenCalledTimes(3);
    const onChange = authority.mock.calls[0]![3];
    onChange({
      schema: '*',
      table: 'person_virtual_machines',
      id: host.vmId,
      personId: host.personId,
      organizationId: host.organizationId,
      workspaceId: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveTeamReturn).toHaveBeenCalledTimes(3);
    onChange({
      schema: 'public',
      table: 'allrice_memberships',
      id: null,
      personId: host.personId,
      organizationId: host.organizationId,
      workspaceId: delivery.workspaceId,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveTeamReturn).toHaveBeenCalledTimes(4);
  } finally {
    await runtime.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
