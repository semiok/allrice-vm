import { randomUUID } from 'node:crypto';
import * as database from '@allrice/database';
import { describe, expect, it, vi } from 'vitest';
import {
  createAccountTaskRuntime,
  nextTeamReturnRetry,
  promptAcceptanceRpcResult,
} from './account-task-runtime.js';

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
    expect(enqueuePrompt).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    const pending = await submitted;
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ taskId, requestId });
    readPromptAcceptance.mockResolvedValue({
      state: 'running',
      nativeAccepted: true,
    });
    const receipt = await runtime.prompt(
      context,
      envelope({ sessionId: nativeSessionId, requestId }),
      stop.signal,
      taskId,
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
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'uncertain' }),
    ).toBeUndefined();
  });
});

it('backs off repeated Team return failures with a two-minute ceiling', () => {
  let previous = 0;
  expect(
    Array.from({ length: 8 }, () => (previous = nextTeamReturnRetry(previous))),
  ).toEqual([4_000, 8_000, 16_000, 32_000, 64_000, 120_000, 120_000, 120_000]);
});
