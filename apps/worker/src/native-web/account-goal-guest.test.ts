import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type {
  DEntryEmployeeSessionBinding,
  DEntryGoalScope,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent';
import CommandRuntime, { parseCommand } from '@deepseek-ai/dsh-commands';
import { GoalService } from '@deepseek-ai/dsh-goal';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createScope } from '@deepseek-ai/dsh-scope';
import SessionStore, {
  SessionId,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  guardAccountGoalService,
  installAccountGoalGuest,
} from './account-goal-guest.js';

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

async function fixture(
  overrides: Partial<Parameters<typeof installAccountGoalGuest>[1]> = {},
) {
  const ctx = new Context();
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(CommandRuntime);
  await ctx.plugin(guardAccountGoalService(GoalService));

  const packages = createRequire(import.meta.url);
  const fromWebApp = createRequire(
    packages.resolve('@deepseek-ai/dsh-web-app/package.json'),
  );
  await ctx.plugin(
    await import(
      pathToFileURL(fromWebApp.resolve('@deepseek-ai/dsh-command-goal')).href
    ),
  );

  const host = {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 7,
    generation: randomUUID(),
  };
  const scope: DEntryGoalScope = {
    host,
    employeeInstanceId: randomUUID(),
    nativeSessionId: SessionId(randomUUID()),
    executionId: randomUUID(),
    attemptId: randomUUID(),
    loginSessionId: randomUUID(),
  };
  const preset = 'fixture-preset';
  const binding: DEntryEmployeeSessionBinding = {
    ...host,
    employeeInstanceId: scope.employeeInstanceId,
    nativeSessionId: scope.nativeSessionId,
    cwd: '/work/employees/' + scope.employeeInstanceId,
    parentNativeSessionId: null,
    threadId: randomUUID(),
    workspaceId: randomUUID(),
    nativeWorkspaceId: randomUUID(),
    preset: {
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      agentPreset: preset,
    },
  };
  ctx.provide('agentPresets', {
    composedPreset: () => preset,
  } as Context['agentPresets']);
  ctx.sessionProjections.register({
    key: 'agentPreset',
    stateVersion: 1,
    stateSchema: z.literal(preset),
    init: () => preset,
    apply: (state) => state,
  });
  const session = ctx.sessions.create(scope.nativeSessionId as SessionId, {
    meta: { cwd: binding.cwd, agentPreset: preset },
  });
  const lifecycle = { status: 'idle', wait: Promise.resolve() };
  const agent = {
    id: session.id,
    session,
    ctx,
    get status() {
      return lifecycle.status;
    },
    inbox: { nextStep: [], nextTurn: [], prepend: vi.fn(), remove: vi.fn() },
    cancel: vi.fn(),
    whenIdle: () => lifecycle.wait,
  } as unknown as Agent;
  Object.assign(agent, { ctx: createScope(ctx, agent).ctx });
  await ctx.agents.register(agent);
  ctx.provide('sessionController', {
    resolveAgent: async () => ({ agent }),
  } as Context['sessionController']);

  let stored: readonly SessionEvent[] = [];
  ctx.on('session/flush', (subject) => {
    if (subject === session) stored = subject.snapshotEvents();
  });
  ctx.provide('sessionPersistence', {
    async open() {
      return {
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        read: async (from: number) => ({ events: stored.slice(from) }),
        close: async () => {},
      };
    },
  } as unknown as Context['sessionPersistence']);
  const signal = new AbortController().signal;
  const guest = installAccountGoalGuest(ctx, {
    host,
    lifetime: signal,
    readSession: async () => ({ binding }),
    runLinux: async () => {
      throw Error('unexpected Linux operation');
    },
    parseCommand,
    authorize: async () => {},
    authorizeRound: async () => {},
    recordMutation: async () => {},
    ...overrides,
  });
  const native = agentEvents(ctx, agent);
  return { ctx, guest, scope, agent, session, native, lifecycle, signal };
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
      { messages: [message], turn: 1, step: 1, signal },
      async () => ({ kind: 'enter', messages: [message] }),
    );
    expect(decision.kind).toBe('enter');
    const input = session.append('user/message', message);
    const nativeAttemptId = 'native-attempt-1';
    native.emit('agent/assistant-stream', {
      frame: {
        type: 'start',
        attemptId: nativeAttemptId,
        turn: 1,
        step: 1,
        revision: 1,
      },
    });
    const request = {
      id: agent.id,
      nativeAttemptId,
      cursor: input.seq,
      turn: 1,
    };
    expect(
      await guest.readRound({ ...request, nativeAttemptId: 'other' }, signal),
    ).toBeNull();
    expect(
      await guest.readRound({ ...request, cursor: input.seq - 1 }, signal),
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
