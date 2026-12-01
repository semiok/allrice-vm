import { randomUUID } from 'node:crypto';
import type {
  DEntryEmployeeSessionBinding,
  DEntryGoalScope,
  RequestContext,
} from '@allrice/contracts';
import type { DEntryGoalActivation } from '@allrice/database';
import { expect, it, vi } from 'vitest';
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
  return { host, life, queue, invoke, runtime, row, proof };
}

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
