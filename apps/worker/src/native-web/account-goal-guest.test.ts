import { executeNativeTool } from '../../test/native-tool-call.fixture.js';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import { GoalService } from '@deepseek-ai/dsh-goal';
import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm';
import { LlmAttemptId, ToolCallId } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope';
import { SessionId } from '@deepseek-ai/dsh-session';
import { SubagentRunId } from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-tool-skill';
import { ToolStep } from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { createAccountGoalGuestFixture as fixture } from '../../test/account-goal-guest.fixture.js';
import { createFixtureSession } from '../../test/native-session.fixture.js';
import type { installAccountGoalGuest } from './account-goal-guest.js';
import { isDirectCreator } from './account-capabilities/subagent-policy.js';

const modelSelection = { provider: 'fixture', model: 'fixture' };

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

it('uses the native terminal tool for the exact round and clears a joined Goal before starting another', async () => {
  let loginCurrent = true;
  const f = await fixture(
    {
      async authorizeRound() {
        if (!loginCurrent) throw new HarnessError('login revoked', 'DENIED');
      },
    },
    true,
  );
  const { ctx, guest, scope, agent, session, signal, native, lifecycle } = f;
  try {
    const activation = {
      scope,
      mutation: { operation: 'create', objective: 'Finish the work' },
    } as const;
    const { value } = await guest.mutate(activation, signal);
    const expected = { id: value.id, revision: value.revision };
    const line = '/goal clear';
    expect(await guest.planCommand({ id: agent.id, line }, signal)).toEqual({
      kind: 'clear',
      expected,
    });
    await expect(
      guest.clear({ id: agent.id, expected, line }, signal),
    ).rejects.toThrow();
    expect(ctx.tools.get('create_goal', agent)).toBeUndefined();
    expect(ctx.tools.get('get_goal')).toBeUndefined();
    expect(ctx.tools.get('update_goal', agent)).toBeUndefined();
    lifecycle.status = 'running';
    session.append('turn/start', { turn: 1 });
    const message = createUserMessage({
      content: [{ type: 'text', text: value.objective }],
      source: {
        kind: 'goal',
        goalId: value.id,
        revision: value.revision,
        round: 1,
      },
    });
    const assemble = () =>
      ctx.agents.withInitiator(agent, () =>
        ctx.systemPrompt.assemble({
          ...assembleContextFor(agent, signal),
          toolStep: ToolStep.capture(ctx.tools, agent),
        }),
      );
    native.emit('agent/inbox/claimed', { message, turn: 1 });
    native.emit('agent/inbox/claimed', {
      message: createUserMessage({
        content: [{ type: 'text', text: 'Ordinary request' }],
        source: { kind: 'user' },
      }),
      turn: 1,
    });
    expect((await assemble()).tools).toEqual([]);
    expect(ctx.tools.get('update_goal', agent)).toBeUndefined();

    const assemblyFailure = Error('Tool assembly did not complete');
    const transform = vi.fn(() => {
      throw assemblyFailure;
    });
    const unregister = ctx.on('system-prompt/assemble', transform);
    native.emit('agent/inbox/claimed', { message, turn: 1 });
    await expect(assemble()).rejects.toBe(assemblyFailure);
    expect(transform).toHaveBeenCalledOnce();
    unregister();
    expect(ctx.tools.get('update_goal', agent)).toBeUndefined();

    native.emit('agent/inbox/claimed', { message, turn: 1 });
    const assembly = await assemble();
    expect(assembly.tools.map(({ name }) => name).sort()).toEqual([
      'get_goal',
      'update_goal',
    ]);
    const foreign = { ...agent, id: SessionId(randomUUID()) } as Agent;
    const foreignScope = createScope(ctx, foreign);
    await foreignScope.ctx.plugin({
      inject: ['tools'],
      apply(scope) {
        for (const { name } of assembly.tools) {
          const definition = ctx.tools.get(name, agent);
          expect(definition).toBeDefined();
          scope.tools.register({ ...definition! });
        }
      },
    });
    const snapshot = vi.fn();
    const stopSnapshot = ctx.on(
      'system-prompt/assemble',
      (_input, context, next) => {
        if (context.scope === foreign)
          snapshot(
            ctx.tools
              .getAll(foreign)
              .map(({ name }) => name)
              .sort(),
          );
        return next();
      },
      { global: true, prepend: true },
    );
    try {
      const mismatched = await ctx.systemPrompt.assemble({
        ...assembleContextFor(agent, signal),
        scope: foreign,
      });
      expect(snapshot).toHaveBeenCalledWith(['get_goal', 'update_goal']);
      expect(mismatched.tools).toEqual([]);
    } finally {
      stopSnapshot();
      await foreignScope.dispose();
    }
    const admitted = await native.waterfall(
      'agent/pre-step',
      { messages: [message], turn: 1, step: 1, signal, modelSelection },
      async () => ({ kind: 'enter', messages: [message] }),
    );
    expect(admitted.kind).toBe('enter');
    const update = ctx.tools.get('update_goal', agent);
    expect(update).toBe(guest.toolDefinition(agent, 'update_goal'));
    expect(update?.parameters).toMatchObject({
      properties: { action: { enum: ['complete', 'blocked'] } },
    });
    session.append('user/message', message, { surfaceOp: 'append' });
    const finish = (goalId: string = value.id, revision = value.revision) =>
      ctx.agents.withInitiator(agent, () =>
        executeNativeTool(ctx.tools, {
          agent,
          name: 'update_goal',
          callId: ToolCallId(randomUUID()),
          arguments: {
            goal_id: goalId,
            revision,
            action: 'complete',
          },
          signal,
        }),
      );
    loginCurrent = false;
    const revoked = await finish();
    expect(revoked).toMatchObject({
      isError: true,
      error: { info: { code: 'DENIED' } },
    });
    for (let repeat = 0; repeat < 3; repeat++)
      expect(await finish(randomUUID(), value.revision + 1)).toEqual(revoked);
    expect(ctx.goals.get(agent)?.phase).toBe('active');
    loginCurrent = true;
    for (const [goalId, revision, field, code] of [
      [randomUUID(), value.revision, 'goal_id', 'GOAL_ID_MISMATCH'],
      [value.id, value.revision + 1, 'revision', 'GOAL_REVISION_MISMATCH'],
      [randomUUID(), value.revision, 'goal_id', 'GOAL_ID_MISMATCH'],
    ] as const) {
      expect(await finish(goalId, revision)).toMatchObject({
        isError: true,
        error: {
          info: { code },
          message: expect.stringMatching(new RegExp(field + '.*get_goal')),
        },
      });
      expect(ctx.goals.get(agent)).toMatchObject({
        ...expected,
        phase: 'active',
      });
    }
    expect(agent.cancel).not.toHaveBeenCalled();
    const finished = await finish();
    if (finished.isError) throw finished.error;
    expect(ctx.goals.get(agent)).toMatchObject({
      id: expected.id,
      revision: expected.revision + 1,
      phase: 'complete',
    });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    lifecycle.status = 'idle';
    expect(guest.toolDefinition(agent, 'update_goal')).toBeUndefined();
    await expect(
      guest.close({ scope, disposition: 'natural' }),
    ).resolves.toMatchObject({
      receipt: { join: { joined: true } },
    });
    expect(ctx.tools.get('update_goal', agent)).toBeUndefined();
    await expect(
      guest.clear({ id: agent.id, expected, line }, signal),
    ).rejects.toThrow();
    await expect(
      guest.clear(
        {
          id: agent.id,
          expected: { id: expected.id, revision: expected.revision + 1 },
          line,
        },
        signal,
      ),
    ).resolves.toMatchObject({ result: { kind: 'success' } });
    expect(ctx.goals.get(agent)).toBeUndefined();
    await expect(
      guest.mutate(
        {
          ...activation,
          scope: {
            ...scope,
            executionId: randomUUID(),
            attemptId: randomUUID(),
          },
        },
        signal,
      ),
    ).resolves.toMatchObject({ value: { phase: 'active' } });
  } finally {
    await ctx.fiber.dispose();
  }
});

async function addChild(f: Awaited<ReturnType<typeof fixture>>, parent: Agent) {
  const session = await createFixtureSession(f.ctx, SessionId(randomUUID()), {
    meta: {
      cwd: f.session.header.cwd,
      origin: 'subagent',
      parentSession: parent.id,
      delegationDepth: (parent.session.header.delegationDepth ?? 0) + 1,
    },
  });
  const child = {
    id: session.id,
    session,
    status: 'running',
    cancel: vi.fn(),
    ctx: f.ctx,
  } as unknown as Agent;
  const detach = f.ctx.agents.enter(child);
  const id = child.id;
  const info = {
    id,
    parentSessionId: parent.id,
    runId: SubagentRunId(randomUUID()),
    local: true,
    provider: 'fixture',
  };
  const carrier = scopeTarget({} as Context['subagents'], parent);
  f.ctx.emit(carrier, 'subagent/start', info);
  return {
    child,
    async detach(stopReason: 'completed' | 'error' = 'completed') {
      await detach();
      f.ctx.emit(carrier, 'subagent/end', { ...info, stopReason });
    },
  };
}

it('denies unscoped native writes and executes one authorized stock /goal command', async () => {
  const f = await fixture();
  const { ctx, guest, scope, agent, session, signal } = f;
  try {
    const start = session.seq;
    expect(() => ctx.goals.create(agent, { objective: 'without A4' })).toThrow(
      'D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED',
    );
    expect(() =>
      guest.mutate(
        {
          scope,
          mutation: {
            operation: 'create',
            objective: 'over cap',
            maxGoalRounds: 17,
          },
        },
        signal,
      ),
    ).toThrow('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    const line = '/goal Produce the validation report';
    const plan = await guest.planCommand({ id: agent.id, line }, signal);
    expect(plan).toEqual({
      kind: 'mutation',
      mutation: {
        operation: 'create',
        objective: 'Produce the validation report',
      },
    });
    expect(session.seq).toBe(start);
    if (plan.kind !== 'mutation') throw Error('expected stock mutation');
    const original = await guest.mutate(
      { scope, mutation: plan.mutation, line },
      signal,
    );
    expect(original.receipt).toMatchObject({
      maxRounds: 16,
      nextRound: 1,
      scope,
    });
    expect(original.commandResult).toMatchObject({
      commandId: expect.any(String),
      result: { kind: 'success' },
    });
    expect(
      await guest.mutate({ scope, mutation: plan.mutation, line }, signal),
    ).toBe(original);
    expect(session.snapshotEvents().map(({ type }) => type)).toEqual([
      'command/run',
      'goal/change',
      'command/done',
    ]);

    const closed = await guest.close({
      scope,
      disposition: 'pause',
      expected: { id: original.value.id, revision: original.value.revision },
      line: '/goal pause',
    });
    expect(closed).toMatchObject({
      receipt: {
        mutation: original.receipt,
        acceptance: { kind: 'none' },
        join: { joined: true },
      },
      value: { phase: 'paused', activation: 'disarmed' },
      commandResult: { result: { kind: 'success' } },
    });
    await f.detachAgent();
    expect(ctx.agents.get(agent.id)).toBeUndefined();
    expect(
      guest.close({
        scope,
        disposition: 'pause',
        expected: { id: original.value.id, revision: original.value.revision },
        line: '/goal pause',
      }),
    ).toBe(closed);
    expect(() =>
      guest.close({
        scope,
        disposition: 'pause',
        expected: { id: original.value.id, revision: original.value.revision },
        line: '/goal PAUSE',
      }),
    ).toThrow('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
  } finally {
    await ctx.fiber.dispose();
  }
});

it('fences a delayed native mutation when close is already in flight', async () => {
  const started = gate();
  const authorization = gate();
  const f = await fixture({
    async authorize(_request, signal) {
      started.open();
      await authorization.ready;
      signal.throwIfAborted();
    },
  });
  try {
    const args = {
      scope: f.scope,
      mutation: {
        operation: 'create',
        objective: 'Paused before native write',
      },
    } as const;
    const mutation = f.guest.mutate(args, f.signal);
    const refused = expect(mutation).rejects.toThrow(
      'D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED',
    );
    await started.ready;
    const closing = f.guest.close({ scope: f.scope, disposition: 'revoke' });
    authorization.open();
    await refused;
    expect(await closing).toMatchObject({
      receipt: {
        mutation: null,
        acceptance: { kind: 'none' },
        join: { joined: true },
      },
    });
    expect(f.session.snapshotEvents()).toHaveLength(0);
    expect(() => f.guest.mutate(args, f.signal)).toThrow(
      'D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED',
    );
  } finally {
    authorization.open();
    await f.ctx.fiber.dispose();
  }
});

it('binds the round to its durable message and live native assistant attempt', async () => {
  const f = await fixture();
  const { ctx, guest, scope, agent, session, signal, native } = f;
  try {
    const { value } = await guest.mutate(
      {
        scope,
        mutation: {
          operation: 'create',
          objective: 'One exactly observed round',
        },
      },
      signal,
    );
    session.append('turn/start', { turn: 1 });
    const message = createUserMessage({
      content: [{ type: 'text', text: 'Act on the adopted goal' }],
      source: {
        kind: 'goal',
        goalId: value.id,
        revision: value.revision,
        round: 1,
      },
    });
    const decision = await native.waterfall(
      'agent/pre-step',
      { messages: [message], turn: 1, step: 1, signal, modelSelection },
      async () => ({ kind: 'enter', messages: [message] }),
    );
    expect(decision.kind).toBe('enter');
    const input = session.append('user/message', message, {
      surfaceOp: 'append',
    });
    const reminder = createUserMessage({
      content: [{ type: 'text', text: 'Repeated tool invocation' }],
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'get_goal × 3',
      },
    });
    const catalog = createUserMessage({
      content: [{ type: 'text', text: 'Current skill catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
    });
    const messages = [catalog, reminder];
    await expect(
      native.waterfall(
        'agent/pre-step',
        { messages, turn: 1, step: 2, signal, modelSelection },
        async () => ({ kind: 'enter', messages }),
      ),
    ).resolves.toMatchObject({ kind: 'enter' });
    const catalogEvent = session.append('user/message', catalog, {
      surfaceOp: 'append',
    });
    const notice = session.append('user/message', reminder, {
      surfaceOp: 'append',
    });
    const compactionId = CompactionId(randomUUID());
    const compaction = session.append('compaction/start', {
      compactionId,
      turn: 1,
    });
    const summary = [
      { type: 'text' as const, text: 'Compacted native context' },
    ];
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary,
      shadowedRange: { start: catalogEvent.seq, end: notice.seq },
      shadowedSeqs: [catalogEvent.seq, notice.seq],
      shadowedTokenCount: 0,
      provider: 'fixture',
      model: 'fixture',
    });
    const checkpoint = session.append(
      'user/message',
      createUserMessage({
        content: summary,
        source: {
          kind: 'compact-checkpoint',
          compactionId,
        },
      }),
      {
        surfaceOp: {
          op: 'replace',
          startSeq: catalogEvent.seq,
          endSeq: notice.seq,
        },
        sourceEventSeqs: [
          compaction.seq,
          summaryEvent.seq,
          input.seq,
          catalogEvent.seq,
          notice.seq,
        ],
      },
    );
    const boundary = session.append('compaction/end', {
      compactionId,
      turn: 1,
    });
    const nativeAttemptId = LlmAttemptId('native-attempt-1');
    native.emit('agent/assistant-stream', {
      frame: {
        type: 'start',
        attemptId: nativeAttemptId,
        turn: 1,
        step: 2,
        revision: 1,
      },
    });
    const request = {
      id: agent.id,
      nativeAttemptId,
      cursor: boundary.seq,
      turn: 1,
    };
    expect(
      await guest.readRound({ ...request, nativeAttemptId: 'other' }, signal),
    ).toBeNull();
    expect(
      await guest.readRound({ ...request, cursor: input.seq - 1 }, signal),
    ).toBeNull();
    expect(
      await guest.readRound({ ...request, cursor: checkpoint.seq }, signal),
    ).toBeNull();
    const proof = await guest.readRound(request, signal);
    expect(proof).toMatchObject({
      receipt: {
        scope,
        round: 1,
        nativeTurn: 1,
        cursor: input.seq,
        messageId: message.id,
      },
    });
    native.emit('agent/assistant-stream', {
      frame: {
        type: 'end',
        attemptId: nativeAttemptId,
        revision: 2,
        index: 0,
        outcome: { kind: 'abandoned' },
      },
    });
    expect(await guest.readRound(request, signal)).toBeNull();
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    expect(await guest.close({ scope, disposition: 'revoke' })).toMatchObject({
      receipt: {
        acceptance: { kind: 'accepted', receipts: [proof?.receipt] },
        join: { joined: true },
      },
    });
  } finally {
    await ctx.fiber.dispose();
  }
});

it('does not adopt the first native round after the original login loses its grant', async () => {
  const checking = gate();
  const authorization = gate();
  const f = await fixture({
    async authorizeRound() {
      checking.open();
      await authorization.ready;
      throw Error('original login revoked');
    },
  });
  try {
    const { value, receipt } = await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Stop before accepting the first input',
        },
      },
      f.signal,
    );
    f.session.append('turn/start', { turn: 1 });
    const message = createUserMessage({
      content: [{ type: 'text', text: 'Cannot be accepted after revocation' }],
      source: {
        kind: 'goal',
        goalId: value.id,
        revision: value.revision,
        round: 1,
      },
    });
    const decision = f.native.waterfall(
      'agent/pre-step',
      {
        messages: [message],
        turn: 1,
        step: 1,
        signal: f.signal,
        modelSelection,
      },
      async () => ({ kind: 'enter', messages: [message] }),
    );
    await checking.ready;
    authorization.open();
    expect(await decision).toEqual({ kind: 'reject' });
    f.session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } });
    expect(
      f.session.snapshotEvents().filter(({ type }) => type === 'user/message'),
    ).toHaveLength(0);
    expect(
      await f.guest.close({ scope: f.scope, disposition: 'revoke' }),
    ).toMatchObject({
      receipt: {
        mutation: receipt,
        acceptance: { kind: 'none' },
        join: { joined: true },
      },
    });
  } finally {
    authorization.open();
    await f.ctx.fiber.dispose();
  }
});

it('holds the Goal close receipt until its aborted A2 namespace joins', async () => {
  const aborted = gate();
  const namespaceJoined = gate();
  const f = await fixture({
    async runLinux(_id, _request, signal) {
      signal.addEventListener('abort', aborted.open, { once: true });
      const done = namespaceJoined.ready.then(() => ({
        code: null,
        signal: 'SIGKILL' as const,
        revoked: true,
      }));
      return {
        stdin: new Writable(),
        stdout: (async function* () {})(),
        stderr: (async function* () {})(),
        done,
        assertCurrent: async () => signal.throwIfAborted(),
        cancelAndWait: async () => {
          await done;
        },
      };
    },
  });
  try {
    await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Join the original namespace',
        },
      },
      f.signal,
    );
    const execution = await f.guest.runLinux(
      f.agent.id,
      { entry: 'shell', command: 'fixture pending namespace', readOnly: false },
      f.signal,
    );
    let settled = false;
    const close = Promise.resolve(
      f.guest.close({
        scope: f.scope,
        disposition: 'revoke',
      }),
    ).then((result) => {
      settled = true;
      return result;
    });
    await aborted.ready;
    expect(settled).toBe(false);
    namespaceJoined.open();
    await execution.done;
    expect(await close).toMatchObject({ receipt: { join: { joined: true } } });
  } finally {
    namespaceJoined.open();
    await f.ctx.fiber.dispose();
  }
});

it('escalates a natural family join and retains failed descendant teardown after detachment', async () => {
  const joining = gate();
  const joined = gate();
  const f = await fixture();
  const waitForTreeWork = vi.fn(async (_root: Agent) => {});
  waitForTreeWork.mockImplementationOnce(async (root: Agent) => {
    expect(root).toBe(f.agent);
    joining.open();
    await joined.ready;
  });
  f.ctx.provide('subagents', {
    rootOf: () => f.agent,
    waitForTreeWork,
  } as unknown as Context['subagents']);
  try {
    await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Keep an unjoined child fenced',
        },
      },
      f.signal,
    );
    const { child, detach } = await addChild(f, f.agent);
    waitForTreeWork.mockImplementationOnce(async (root: Agent) => {
      expect(root).toBe(f.agent);
      expect(child.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'parent' });
      await detach('error');
      throw Error('native child handle teardown unconfirmed');
    });
    f.ctx.goals.disarm(f.agent);
    const natural = f.guest.close({ scope: f.scope, disposition: 'natural' });
    const failed = Promise.resolve(natural).catch((error: unknown) => error);
    await joining.ready;
    expect(f.guest.close({ scope: f.scope, disposition: 'revoke' })).toBe(
      natural,
    );
    expect(child.cancel).toHaveBeenCalledOnce();
    joined.open();
    expect(await failed).toMatchObject({
      message: 'native child handle teardown unconfirmed',
    });
    expect(f.ctx.agents.get(child.id)).toBeUndefined();
    await expect(
      f.guest.close({ scope: f.scope, disposition: 'revoke' }),
    ).rejects.toThrow('native child handle teardown unconfirmed');
    expect(child.cancel).toHaveBeenCalledOnce();
  } finally {
    joined.open();
    await f.ctx.fiber.dispose();
  }
});

it('runs the original A2 write-finish hook when the Goal closes during registration', async () => {
  const toolJoined = gate();
  const finish = vi.fn(async () => {});
  const linux = vi.fn<
    Parameters<typeof installAccountGoalGuest>[1]['runLinux']
  >(async (_id, _request, active, startupFailureJoined) => {
    expect(active.aborted).toBe(true);
    await startupFailureJoined?.();
    throw active.reason;
  });
  const f = await fixture({ runLinux: linux });
  try {
    await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Settle the registered write',
        },
      },
      f.signal,
    );
    f.lifecycle.status = 'running';
    f.lifecycle.wait = toolJoined.ready;
    const closing = f.guest.close({ scope: f.scope, disposition: 'revoke' });
    await expect(
      f.guest.runLinux(
        f.agent.id,
        { entry: 'shell', command: 'fixture never executes', readOnly: false },
        f.signal,
        finish,
      ),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    expect(linux).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    f.lifecycle.status = 'idle';
    toolJoined.open();
    expect(await closing).toMatchObject({
      receipt: { join: { joined: true } },
    });
  } finally {
    toolJoined.open();
    await f.ctx.fiber.dispose();
  }
});

it('joins the selected child tree and leaves the original parent open for later work', async () => {
  const entered = gate();
  const released = gate();
  const f = await fixture();
  const waitForTreeWork = vi.fn(async (_root: Agent) => {});
  f.ctx.provide('subagents', {
    rootOf: () => f.agent,
    waitForTreeWork,
  } as unknown as Context['subagents']);
  try {
    await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Join only the owned tree',
        },
      },
      f.signal,
    );
    const direct = await addChild(f, f.agent);
    const deeper = await addChild(f, direct.child);
    const second = await addChild(f, f.agent);
    waitForTreeWork.mockImplementationOnce(async (parent: Agent) => {
      expect(parent).toBe(f.agent);
      for (const { child } of [direct, second])
        expect(child.cancel).toHaveBeenCalledExactlyOnceWith({
          kind: 'parent',
        });
      expect(deeper.child.cancel).not.toHaveBeenCalled();
      entered.open();
      await released.ready;
      await deeper.detach();
      await direct.detach();
      await second.detach();
    });
    let settled = false;
    const close = Promise.resolve(
      f.guest.close({
        scope: f.scope,
        disposition: 'revoke',
      }),
    ).then((receipt) => {
      settled = true;
      return receipt;
    });
    await entered.ready;
    expect(settled).toBe(false);
    released.open();
    expect(await close).toMatchObject({ receipt: { join: { joined: true } } });
    expect(waitForTreeWork).toHaveBeenCalledTimes(2);
    expect(deeper.child.cancel).not.toHaveBeenCalled();
    const later = await addChild(f, f.agent);
    try {
      await f.ctx.agents.announce(later.child, 'startup');
      expect(isDirectCreator(f.ctx, later.child, f.agent)).toBe(true);
    } finally {
      await later.detach();
    }
  } finally {
    released.open();
    await f.ctx.fiber.dispose();
  }
});

it.each(['completed', 'error'] as const)(
  'uses the native terminal edge after a naturally detached child (%s)',
  async (reason) => {
    const f = await fixture();
    try {
      await f.guest.mutate(
        {
          scope: f.scope,
          mutation: { operation: 'create', objective: 'Join the Goal child' },
        },
        f.signal,
      );
      const child = await addChild(f, f.agent);
      await child.detach(reason);
      f.ctx.goals.disarm(f.agent);
      const closing = f.guest.close({ scope: f.scope, disposition: 'natural' });
      if (reason === 'error')
        await expect(closing).rejects.toThrow(
          'D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED',
        );
      else
        await expect(closing).resolves.toMatchObject({
          receipt: { join: { joined: true } },
        });
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

it.each([false, true])(
  'joins a completed Goal when pause races its natural close (cached %s)',
  async (cached) => {
    const f = await fixture();
    try {
      const original = await f.guest.mutate(
        {
          scope: f.scope,
          mutation: {
            operation: 'create',
            objective: 'Reach the terminal Goal',
          },
        },
        f.signal,
      );
      const expected = {
        id: original.value.id,
        revision: original.value.revision,
      };
      GoalService.prototype.complete.call(f.ctx.goals, f.agent, expected);
      if (cached)
        await f.guest.close({ scope: f.scope, disposition: 'natural' });
      const result = await f.guest.close({
        scope: f.scope,
        disposition: 'pause',
        expected,
        line: '/goal pause',
      });
      expect(result).toMatchObject({
        receipt: { join: { joined: true } },
        value: {
          id: expected.id,
          revision: expected.revision + 1,
          phase: 'complete',
          activation: 'disarmed',
        },
      });
      expect(result?.commandResult).toBeUndefined();
    } finally {
      await f.ctx.fiber.dispose();
    }
  },
);

it('answers a stored pause only when the exact native pause succeeded', async () => {
  const f = await fixture();
  try {
    const original = await f.guest.mutate(
      {
        scope: f.scope,
        mutation: { operation: 'create', objective: 'Prove the pause outcome' },
      },
      f.signal,
    );
    await f.guest.close({ scope: f.scope, disposition: 'revoke' });
    expect(() =>
      f.guest.close({
        scope: f.scope,
        disposition: 'pause',
        expected: { id: original.value.id, revision: original.value.revision },
        line: '/goal pause',
      }),
    ).toThrow('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it('honors the exact native pause while a natural close is joining', async () => {
  const started = gate();
  const released = gate();
  const f = await fixture();
  f.ctx.provide('subagents', {
    async waitForTreeWork() {
      started.open();
      await released.ready;
    },
  } as unknown as Context['subagents']);
  try {
    const original = await f.guest.mutate(
      {
        scope: f.scope,
        mutation: {
          operation: 'create',
          objective: 'Confirm the exact pending pause',
        },
      },
      f.signal,
    );
    f.ctx.goals.disarm(f.agent);
    const natural = f.guest.close({ scope: f.scope, disposition: 'natural' });
    await started.ready;
    const pause = f.guest.close({
      scope: f.scope,
      disposition: 'pause',
      expected: { id: original.value.id, revision: original.value.revision },
      line: '/goal pause',
    });
    released.open();
    const result = await pause;
    expect(await natural).toBe(result);
    expect(result).toMatchObject({
      value: { phase: 'paused', activation: 'disarmed' },
      commandResult: { result: { kind: 'success' } },
    });
  } finally {
    released.open();
    await f.ctx.fiber.dispose();
  }
});

it('rejects an unauthorized Goal round before downstream agent/pre-step hooks run and authorizes post-input Goal compaction', async () => {
  let authorized = false;
  const f = await fixture(
    {
      async authorizeRound() {
        if (!authorized) throw Error('Goal login revoked');
      },
    },
    true,
  );
  const { ctx, guest, scope, agent, session, signal, native, lifecycle } = f;
  try {
    const { value } = await guest.mutate(
      {
        scope,
        mutation: {
          operation: 'create',
          objective: 'Compact long Goal session',
        },
      },
      signal,
    );
    lifecycle.status = 'running';
    session.append('turn/start', { turn: 1 });
    const message = createUserMessage({
      content: [{ type: 'text', text: value.objective }],
      source: {
        kind: 'goal',
        goalId: value.id,
        revision: value.revision,
        round: 1,
      },
    });
    const downstreamPreStep = vi.fn(async () => ({
      kind: 'enter' as const,
      messages: [message],
    }));
    const removeDownstream = ctx.on(
      'agent/pre-step',
      () => downstreamPreStep(),
      { global: true },
    );
    try {
      native.emit('agent/inbox/claimed', { message, turn: 1 });
      await expect(
        native.waterfall(
          'agent/pre-step',
          { messages: [message], turn: 1, step: 1, signal, modelSelection },
          async () => ({ kind: 'enter', messages: [message] }),
        ),
      ).resolves.toEqual({ kind: 'reject' });
      expect(downstreamPreStep).not.toHaveBeenCalled();
      expect(ctx.tools.get('update_goal', agent)).toBeUndefined();
    } finally {
      removeDownstream();
    }
  } finally {
    await ctx.fiber.dispose();
  }

  // Authorized Goal round enters pre-step cleanly and authorizes post-input compaction.
  authorized = true;
  const ok = await fixture(
    {
      async authorizeRound() {
        if (!authorized) throw Error('Goal login revoked');
      },
    },
    true,
  );
  try {
    const { value } = await ok.guest.mutate(
      {
        scope: ok.scope,
        mutation: {
          operation: 'create',
          objective: 'Compact long Goal session',
        },
      },
      ok.signal,
    );
    ok.lifecycle.status = 'running';
    const turnStart = ok.session.append('turn/start', { turn: 1 });
    const message = createUserMessage({
      content: [{ type: 'text', text: value.objective }],
      source: {
        kind: 'goal',
        goalId: value.id,
        revision: value.revision,
        round: 1,
      },
    });
    const downstreamPreStep = vi.fn(async () => ({
      kind: 'enter' as const,
      messages: [message],
    }));
    const removeDownstream = ok.ctx.on(
      'agent/pre-step',
      () => downstreamPreStep(),
      { global: true },
    );
    try {
      ok.native.emit('agent/inbox/claimed', { message, turn: 1 });
      await ok.ctx.agents.withInitiator(ok.agent, () =>
        ok.ctx.systemPrompt.assemble(assembleContextFor(ok.agent, ok.signal)),
      );
      const admitted = await ok.native.waterfall(
        'agent/pre-step',
        {
          messages: [message],
          turn: 1,
          step: 1,
          signal: ok.signal,
          modelSelection,
        },
        async () => ({ kind: 'enter', messages: [message] }),
      );
      expect(admitted.kind).toBe('enter');
      expect(downstreamPreStep).toHaveBeenCalledOnce();
      ok.session.append('step/start', { turn: 1, step: 1 });
      const goalEvent = ok.session.append('user/message', message, {
        surfaceOp: 'append',
      });
      const compactionId = CompactionId(randomUUID());
      const compactionStart = ok.session.append('compaction/start', {
        compactionId,
        turn: 1,
      });

      await expect(
        ok.guest.readRound(
          {
            id: ok.agent.id,
            kind: 'compaction',
            nativeAttemptId: compactionId,
            cursor: compactionStart.seq,
            turn: 1,
          },
          ok.signal,
        ),
      ).resolves.toMatchObject({
        receipt: {
          scope: ok.scope,
          goalId: value.id,
          revision: value.revision,
          messageId: message.id,
          cursor: goalEvent.seq,
          nativeTurnStartSequence: turnStart.seq,
        },
      });

      // Negative: compaction with wrong cursor (before compaction/start) is rejected.
      await expect(
        ok.guest.readRound(
          {
            id: ok.agent.id,
            kind: 'compaction',
            nativeAttemptId: compactionId,
            cursor: turnStart.seq,
            turn: 1,
          },
          ok.signal,
        ),
      ).resolves.toBeNull();

      // Negative: after compaction/end or revoked Goal activation, readRound returns null.
      ok.session.append('compaction/end', {
        compactionId,
        turn: 1,
        error: 'Fixture summary was interrupted',
      });
      await expect(
        ok.guest.readRound(
          {
            id: ok.agent.id,
            kind: 'compaction',
            nativeAttemptId: compactionId,
            cursor: compactionStart.seq,
            turn: 1,
          },
          ok.signal,
        ),
      ).resolves.toBeNull();

      const secondCompactionId = CompactionId(randomUUID());
      const secondStart = ok.session.append('compaction/start', {
        compactionId: secondCompactionId,
        turn: 1,
      });
      const idle = gate();
      ok.lifecycle.wait = idle.ready;
      const closed = ok.guest.close({ scope: ok.scope, disposition: 'revoke' });
      await expect(
        ok.guest.readRound(
          {
            id: ok.agent.id,
            kind: 'compaction',
            nativeAttemptId: secondCompactionId,
            cursor: secondStart.seq,
            turn: 1,
          },
          ok.signal,
        ),
      ).resolves.toBeNull();
      ok.session.append('compaction/end', {
        compactionId: secondCompactionId,
        turn: 1,
        error: 'Fixture authority was revoked',
      });
      ok.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      ok.lifecycle.status = 'idle';
      idle.open();
      await closed;
    } finally {
      removeDownstream();
    }
  } finally {
    await ok.ctx.fiber.dispose();
  }
});
