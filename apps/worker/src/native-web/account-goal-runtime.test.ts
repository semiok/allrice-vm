import { randomUUID } from 'node:crypto';
import type {
  DEntryEmployeeSessionBinding,
  DEntryGoalScope,
  RequestContext,
} from '@allrice/contracts';
import {
  DEntryAccountHostLeaseBusy,
  type DEntryGoalActivation,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import { createAccountGoalRuntime } from './account-goal-runtime.js';

function fixture() {
  const host = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 1,
    generation: randomUUID(),
  };
  const scope: DEntryGoalScope = {
    host,
    nativeSessionId: 'root',
    employeeInstanceId: randomUUID(),
    loginSessionId: randomUUID(),
    executionId: randomUUID(),
    attemptId: randomUUID(),
  };
  const request = { operation: 'create', objective: 'Goal' } as const;
  const row: DEntryGoalActivation = {
    scope,
    requestId: 'goal-request',
    request,
    state: 'dispatching',
    mutation: null,
    rounds: [],
    pause: null,
  };
  const proof = {
    scope,
    mutation: null,
    acceptance: { kind: 'none' },
    join: { receiptId: 'original-no-input', joined: true },
  };
  const queue = {
    readGoalWorkHint: vi.fn(async () => ({ retired: true, active: true })),
    settleRetiredGoals: vi.fn(async () => 0),
    listGoalActivations: vi.fn(async () => [row]),
    readGoalActivationCurrent: vi.fn(async () => true),
    fenceGoalClose: vi.fn(async () => true),
    settleGoal: vi.fn(async () => 'settled' as const),
    reserveGoal: vi.fn(),
    recordGoalMutation: vi.fn(async () => true),
  };
  const invoke = vi.fn<
    Parameters<typeof createAccountGoalRuntime>[0]['invoke']
  >(async () => ({ receipt: proof, value: null }));
  const life = new AbortController();
  const runtime = createAccountGoalRuntime({
    host,
    queue: queue as unknown as Parameters<
      typeof createAccountGoalRuntime
    >[0]['queue'],
    invoke,
    lifetime: life.signal,
  });
  const receipt = {
    scope,
    operation: 'create',
    receiptId: 'mutation',
    goalId: 'exact-goal',
    revision: 1,
    maxRounds: 2,
    nextRound: 1,
    mutationCursor: 4,
  } as const;
  function mutate(
    signal: AbortSignal,
    approve?: Parameters<typeof runtime.mutate>[6],
  ) {
    queue.reserveGoal.mockResolvedValue(row);
    return runtime.mutate(
      { sessionId: scope.loginSessionId } as RequestContext,
      {
        nativeSessionId: scope.nativeSessionId,
      } as DEntryEmployeeSessionBinding,
      row.requestId,
      row.request,
      signal,
      undefined,
      approve,
    );
  }
  return { host, life, queue, invoke, runtime, row, proof, receipt, mutate };
}

it.each([
  ['receipt', true],
  ['readback', true],
  ['reverse scope', true],
  ['receipt', false],
  ['readback', false],
  ['reverse scope', false],
] as const)(
  'waits for Goal lease at %s only when the failure is lease busy (%s)',
  async (phase, leaseBusy) => {
    const f = fixture();
    const failure = leaseBusy
      ? new DEntryAccountHostLeaseBusy()
      : Object.assign(Error('fixture PG query canceled'), { code: '57014' });
    const port =
      phase === 'receipt'
        ? f.queue.recordGoalMutation
        : phase === 'readback'
          ? f.queue.readGoalActivationCurrent
          : f.queue.listGoalActivations;
    port.mockRejectedValueOnce(failure);
    const nativeMutation = vi.fn(async () => {
      await f.runtime.recordMutation(f.row.scope, f.receipt, f.life.signal);
      return { receipt: f.receipt, value: { id: f.receipt.goalId } };
    });
    f.invoke.mockImplementationOnce(nativeMutation);

    if (leaseBusy) {
      await expect(f.mutate(f.life.signal)).resolves.toEqual({
        id: f.receipt.goalId,
      });
      expect(port).toHaveBeenCalledTimes(2);
      expect(f.queue.fenceGoalClose).not.toHaveBeenCalled();
    } else {
      await expect(f.mutate(f.life.signal)).rejects.toBe(failure);
      expect(port).toHaveBeenCalledOnce();
      expect(f.queue.fenceGoalClose).toHaveBeenCalledOnce();
    }
    expect(nativeMutation).toHaveBeenCalledOnce();
  },
);

it('closes a dispatched reservation after a Worker dies before it reaches the Guest', async () => {
  const { host, life, queue, invoke, runtime, row, proof } = fixture();
  await runtime.observe(life.signal, true);
  expect(queue.fenceGoalClose).toHaveBeenCalledWith(host, row, undefined, true);
  expect(invoke).toHaveBeenCalledWith(
    'goal-close',
    { scope: row.scope, disposition: 'revoke' },
    life.signal,
  );
  expect(queue.settleGoal).toHaveBeenCalledWith(host, row, proof, 'revoke');
});

it('leaves the writer and Guest idle when the Goal scan is empty', async () => {
  const { life, queue, invoke, runtime } = fixture();
  queue.readGoalWorkHint.mockResolvedValue({ retired: false, active: false });
  await runtime.observe(life.signal, true);
  expect(queue.settleRetiredGoals).not.toHaveBeenCalled();
  expect(queue.listGoalActivations).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it('requires a joined root across generations and a still-selected root before clearing', async () => {
  const f = fixture();
  const selection = new AbortController();
  const binding = {
    nativeSessionId: f.row.scope.nativeSessionId,
  } as DEntryEmployeeSessionBinding;
  let txOpen = false;
  let txOpenDuringInvoke: boolean | undefined;
  const authorize: Parameters<typeof f.runtime.clear>[4] = async (
    _active,
    verify,
  ) => {
    txOpen = true;
    try {
      await verify({} as Parameters<typeof verify>[0]);
    } finally {
      txOpen = false;
    }
  };
  const clear = () =>
    f.runtime.clear(
      binding,
      { id: 'goal', revision: 1 },
      '/goal clear',
      f.life.signal,
      authorize,
      selection.signal,
    );
  await expect(clear()).rejects.toThrow();
  expect(f.queue.listGoalActivations).toHaveBeenCalledWith(
    f.host,
    { nativeSessionId: binding.nativeSessionId, previousGenerations: true },
    expect.anything(),
  );
  const checked = deferred<DEntryGoalActivation[]>();
  f.queue.listGoalActivations.mockReturnValueOnce(checked.promise);
  const pending = clear();
  selection.abort();
  checked.resolve([]);
  await expect(pending).rejects.toThrow();
  expect(f.invoke).not.toHaveBeenCalled();

  const liveSelection = new AbortController();
  f.queue.listGoalActivations.mockResolvedValueOnce([]);
  f.invoke.mockImplementationOnce(async () => {
    txOpenDuringInvoke = txOpen;
    return { ok: true };
  });
  await f.runtime.clear(
    binding,
    { id: 'goal', revision: 1 },
    '/goal clear',
    f.life.signal,
    authorize,
    liveSelection.signal,
  );
  expect(txOpenDuringInvoke).toBe(false);
});

it('fences concurrent goal clear and mutate on the same session while PG locks are released', async () => {
  const f = fixture();
  const binding = {
    nativeSessionId: f.row.scope.nativeSessionId,
  } as DEntryEmployeeSessionBinding;
  const invokeStarted = deferred<void>();
  const releaseInvoke = deferred<void>();
  f.queue.listGoalActivations.mockResolvedValue([]);
  f.invoke.mockImplementationOnce(async () => {
    invokeStarted.resolve();
    await releaseInvoke.promise;
    return { ok: true };
  });
  const clearing = f.runtime.clear(
    binding,
    { id: 'goal', revision: 1 },
    '/goal clear',
    f.life.signal,
    async (_active, verify) => verify({} as Parameters<typeof verify>[0]),
    f.life.signal,
  );
  await invokeStarted.promise;
  // Concurrent clear or mutate on the same session must fail closed while
  // goal-clear RPC is executing outside PG locks.
  await expect(
    f.runtime.clear(
      binding,
      { id: 'goal', revision: 1 },
      '/goal clear',
      f.life.signal,
      async (_active, verify) => verify({} as Parameters<typeof verify>[0]),
      f.life.signal,
    ),
  ).rejects.toThrow();
  await expect(
    f.runtime.mutate(
      { sessionId: f.row.scope.loginSessionId } as RequestContext,
      binding,
      f.row.requestId,
      f.row.request,
      f.life.signal,
    ),
  ).rejects.toThrow();
  releaseInvoke.resolve();
  await clearing;

  // Cleanup on authorize() or invoke('goal-clear') error must release the fence.
  await expect(
    f.runtime.clear(
      binding,
      { id: 'goal', revision: 1 },
      '/goal clear',
      f.life.signal,
      async () => {
        throw new Error('authorize failed');
      },
      f.life.signal,
    ),
  ).rejects.toThrow('authorize failed');
  f.invoke.mockRejectedValueOnce(new Error('guest rpc failed'));
  await expect(
    f.runtime.clear(
      binding,
      { id: 'goal', revision: 1 },
      '/goal clear',
      f.life.signal,
      async (_active, verify) => verify({} as Parameters<typeof verify>[0]),
      f.life.signal,
    ),
  ).rejects.toThrow('guest rpc failed');
  f.invoke.mockResolvedValueOnce({ ok: true });
  await expect(
    f.runtime.clear(
      binding,
      { id: 'goal', revision: 1 },
      '/goal clear',
      f.life.signal,
      async (_active, verify) => verify({} as Parameters<typeof verify>[0]),
      f.life.signal,
    ),
  ).resolves.toEqual({ ok: true });
});

it('keeps the same Worker reservation while the original request is in flight', async () => {
  const { life, queue, invoke, runtime, row } = fixture();
  let resolve!: (row: DEntryGoalActivation | null) => void;
  const reservation = new Promise<DEntryGoalActivation | null>((finish) => {
    resolve = finish;
  });
  queue.reserveGoal.mockReturnValue(reservation);
  const opening = runtime.mutate(
    { sessionId: row.scope.loginSessionId } as RequestContext,
    {
      nativeSessionId: row.scope.nativeSessionId,
    } as DEntryEmployeeSessionBinding,
    row.requestId,
    row.request,
    life.signal,
  );
  await runtime.observe(life.signal, true);
  expect(queue.fenceGoalClose).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  resolve(null);
  await expect(opening).rejects.toThrow();
});

it.each(['admitted', 'disconnected', 'selection changed'] as const)(
  'holds round admission until the original mutation returns (%s)',
  async (outcome) => {
    const f = fixture();
    const request = new AbortController();
    const recorded = deferred<void>();
    const release = deferred<void>();
    f.invoke.mockImplementation(async (command) => {
      if (command === 'goal-close')
        return { receipt: { ...f.proof, mutation: f.receipt }, value: null };
      await f.runtime.recordMutation(f.row.scope, f.receipt, f.life.signal);
      recorded.resolve();
      await release.promise;
      return { receipt: f.receipt, value: null };
    });
    const opening = f.mutate(request.signal, () => {
      if (outcome === 'selection changed') throw Error('root changed');
    });
    const result =
      outcome !== 'admitted'
        ? expect(opening).rejects.toThrow()
        : expect(opening).resolves.toBeNull();
    await recorded.promise;
    const round = f.runtime.authorizeRound(f.row.scope, f.life.signal);
    const admitted =
      outcome !== 'admitted'
        ? expect(round).rejects.toThrow()
        : expect(round).resolves.toBeUndefined();
    expect(f.queue.recordGoalMutation).not.toHaveBeenCalled();
    expect(f.queue.readGoalActivationCurrent).not.toHaveBeenCalled();
    if (outcome === 'disconnected') request.abort();
    else
      f.queue.listGoalActivations.mockResolvedValue([
        { ...f.row, mutation: f.receipt },
      ]);
    release.resolve();
    await Promise.all([result, admitted]);
    expect(f.queue.recordGoalMutation).toHaveBeenCalledTimes(
      outcome === 'disconnected' ? 0 : 1,
    );
    expect(f.queue.fenceGoalClose).toHaveBeenCalledTimes(
      outcome === 'admitted' ? 0 : 1,
    );
  },
);

it.each(['active', 'paused', 'complete', 'blocked'] as const)(
  'settles a durable pause intent only with an exact native terminal outcome (%s)',
  async (phase) => {
    const { host, life, queue, invoke, runtime, row } = fixture();
    const expected = { id: 'exact-goal', revision: 1 };
    const line = '/goal pause';
    const intent = { scope: row.scope, expected, line };
    const mutation = {
      scope: row.scope,
      operation: 'create',
      receiptId: 'mutation',
      goalId: expected.id,
      revision: expected.revision,
      maxRounds: 2,
      nextRound: 1,
      mutationCursor: 4,
    } as const;
    const ticket: DEntryGoalActivation = {
      ...row,
      state: 'uncertain',
      mutation,
      pause: intent,
    };
    const receipt = {
      scope: row.scope,
      mutation,
      acceptance: { kind: 'none' },
      join: { receiptId: 'joined', joined: true },
    };
    queue.listGoalActivations.mockResolvedValue([ticket]);
    invoke.mockResolvedValue({
      receipt,
      value: {
        id: expected.id,
        revision: phase === 'active' ? 1 : 2,
        activation: 'disarmed',
        phase,
      },
    });

    await runtime.observe(life.signal, false);

    expect(queue.fenceGoalClose).toHaveBeenCalledWith(
      host,
      ticket,
      {
        expected,
        line,
      },
      false,
    );
    expect(invoke).toHaveBeenCalledWith(
      'goal-close',
      { scope: ticket.scope, disposition: 'pause', expected, line },
      life.signal,
    );
    if (phase !== 'active')
      expect(queue.settleGoal).toHaveBeenCalledWith(
        host,
        ticket,
        receipt,
        'pause',
      );
    else expect(queue.settleGoal).not.toHaveBeenCalled();
  },
);

it('keeps a live Goal whose mutation arrived after the observer read the ticket', async () => {
  const { host, life, queue, invoke, runtime, row } = fixture();
  queue.fenceGoalClose.mockResolvedValue(false);
  await runtime.observe(life.signal, true);
  expect(queue.fenceGoalClose).toHaveBeenCalledWith(host, row, undefined, true);
  expect(invoke).not.toHaveBeenCalled();
});

it.each([undefined, '/goal pause'])(
  'reads the concurrent native terminal without acknowledging a pause command (%s)',
  async (line) => {
    const { life, queue, invoke, runtime, row, receipt, mutate } = fixture();
    const expected = { id: 'exact-goal', revision: 1 };
    const mutation = receipt;
    invoke.mockImplementationOnce(async () => {
      await runtime.recordMutation(row.scope, receipt, life.signal);
      return { receipt, value: null };
    });
    await mutate(life.signal);
    invoke.mockClear();
    const ticket = { ...row, mutation };
    queue.listGoalActivations.mockResolvedValue([ticket]);
    const reply = deferred<unknown>();
    const observing = deferred<void>();
    invoke.mockImplementation(async () => {
      observing.resolve();
      return reply.promise;
    });

    const observe = runtime.observe(life.signal, true);
    await observing.promise;
    const checkedPause = deferred<void>();
    queue.readGoalActivationCurrent.mockImplementationOnce(async () => {
      checkedPause.resolve();
      return true;
    });
    const value = {
      ...expected,
      revision: 2,
      phase: 'blocked',
      activation: 'disarmed',
    };
    const pause = runtime.pause(
      { sessionId: row.scope.loginSessionId } as RequestContext,
      {
        nativeSessionId: row.scope.nativeSessionId,
        employeeInstanceId: row.scope.employeeInstanceId,
      } as DEntryEmployeeSessionBinding,
      expected,
      life.signal,
      line,
    );
    const result = line
      ? expect(pause).rejects.toThrow()
      : expect(pause).resolves.toEqual(value);
    await checkedPause.promise;
    reply.resolve({
      receipt: {
        scope: row.scope,
        mutation,
        acceptance: { kind: 'none' },
        join: { receiptId: 'joined', joined: true },
      },
      value,
    });
    await Promise.all([result, observe]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(queue.fenceGoalClose).not.toHaveBeenCalled();
  },
);
