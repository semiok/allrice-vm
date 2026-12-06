import type { Agent } from '@deepseek-ai/dsh-agent';
import { expect, it, vi } from 'vitest';
import { createGuestTurnContext } from './turn-context.js';
import type { AccountTurnPrep } from './turn-context-wire.js';

function fixture() {
  const agent = { session: { id: 'session' } } as Agent;
  const turn = new AbortController();
  const lifetime = new AbortController();
  const context = { agent, scope: agent, signal: turn.signal };
  const value: AccountTurnPrep = {
    sessionBinding: {
      binding: {
        organizationId: 'org',
        personId: 'person',
        workspaceId: 'work',
        employeeInstanceId: 'employee',
        vmId: 'vm',
        threadId: 'thread',
        cwd: '/work',
        nativeWorkspaceId: 'native',
        nativeSessionId: 'session',
        parentNativeSessionId: null,
        preset: {
          employeeRevision: 1,
          employeeVersionId: 'version',
          agentPreset: 'preset',
        },
      },
      peerEmployeeIds: [],
      vocational: ['skill'],
    },
    modelRoute: {
      provider: 'openai-codex',
      model: 'current',
      reasoningEffort: 'high',
    },
    brandMediaGrant: { grant: null },
  };
  const readPrep = vi.fn<
    (id: string, signal: AbortSignal) => Promise<AccountTurnPrep | undefined>
  >(async () => value);
  const readDispatch = vi.fn<
    (id: string, signal: AbortSignal) => Promise<AccountTurnPrep>
  >(async () => ({
    ...value,
    modelRoute: { ...value.modelRoute!, model: 'changed' },
  }));
  const authority = createGuestTurnContext({
    lifetime: lifetime.signal,
    eligible: (subject) => subject === agent,
    assertBinding: vi.fn(),
    readPrep,
    readDispatch,
  });
  return {
    agent,
    context,
    value,
    turn,
    lifetime,
    authority,
    readPrep,
    readDispatch,
  };
}

it('shares a single prep across native reassembly and retires it at the decision boundary', async () => {
  const f = fixture();
  await f.authority.withPrep(f.context, async (route) => {
    expect(route).toBe(f.value.modelRoute);
    expect(f.authority.prepFor(f.context)).toBe(f.value);
    expect(f.authority.prepFor({ ...f.context })).toBeUndefined();
    await f.authority.withPrep(f.context, async (nested) =>
      expect(nested).toBe(route),
    );
  });
  expect(f.authority.prepFor(f.context)).toBeUndefined();
  expect(f.readPrep).toHaveBeenCalledOnce();
});

it('reads a fresh dispatch route and lends the binding only to the same request', async () => {
  const f = fixture();
  await f.authority.withPrep(f.context, async () => {
    expect(f.authority.dispatchFor(f.agent, f.turn.signal)).toBeUndefined();
  });
  await f.authority.withDispatch(f.agent, f.turn.signal, async (route) => {
    expect(route?.model).toBe('changed');
    expect(f.authority.dispatchFor(f.agent, f.turn.signal)).toBe(
      f.value.sessionBinding.binding,
    );
    expect(
      f.authority.dispatchFor(f.agent, new AbortController().signal),
    ).toBeUndefined();
  });
  expect(f.authority.dispatchFor(f.agent, f.turn.signal)).toBeUndefined();
  expect(f.readDispatch).toHaveBeenCalledOnce();
});

it('aborts the envelope and refuses delivery after the turn is canceled', async () => {
  const f = fixture();
  const reason = Error('turn canceled');
  f.readPrep.mockImplementationOnce(async (_id, signal) => {
    f.turn.abort(reason);
    expect(signal.reason).toBe(reason);
    return f.value;
  });
  const assemble = vi.fn();
  await expect(f.authority.withPrep(f.context, assemble)).rejects.toBe(reason);
  expect(assemble).not.toHaveBeenCalled();
  expect(f.lifetime.signal.aborted).toBe(false);
});

it('refuses to commit a preparation after the lifetime changes inside assembly', async () => {
  const f = fixture();
  const reason = Error('owner retired');
  await expect(
    f.authority.withPrep(f.context, async () => {
      f.lifetime.abort(reason);
      return 'prepared';
    }),
  ).rejects.toBe(reason);
  expect(f.authority.prepFor(f.context)).toBeUndefined();
});

it.each(['prep', 'dispatch'] as const)(
  'cancels the in-flight %s when only the managed model owner retires',
  async (phase) => {
    const f = fixture();
    const owner = new AbortController();
    const reason = Error('managed model owner retired');
    const reader = phase === 'prep' ? f.readPrep : f.readDispatch;
    reader.mockImplementationOnce(
      async (_id, active) =>
        new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          }),
        ),
    );
    const resume = vi.fn();
    const pending =
      phase === 'prep'
        ? f.authority.withPrep(f.context, resume, owner.signal)
        : f.authority.withDispatch(
            f.agent,
            f.turn.signal,
            resume,
            owner.signal,
          );
    expect(reader).toHaveBeenCalledOnce();
    owner.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(resume).not.toHaveBeenCalled();
    expect(f.turn.signal.aborted).toBe(false);
    expect(f.lifetime.signal.aborted).toBe(false);
  },
);

it('uses the independent assembly reads if the prep has no optional projection', async () => {
  const f = fixture();
  f.readPrep.mockResolvedValueOnce(undefined);
  await f.authority.withPrep(f.context, async (route) => {
    expect(route).toBeUndefined();
    expect(f.authority.prepFor(f.context)).toBeUndefined();
  });
  expect(f.readPrep).toHaveBeenCalledOnce();
});

it('refuses to reuse assembly evidence when the same object is assigned a different turn', async () => {
  const f = fixture();
  await expect(
    f.authority.withPrep(f.context, async () => {
      f.context.signal = new AbortController().signal;
      expect(() => f.authority.prepFor(f.context)).toThrow(
        'D_ENTRY_ACCOUNT_GUEST_REVOKED',
      );
    }),
  ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  expect(f.authority.prepFor(f.context)).toBeUndefined();
});
