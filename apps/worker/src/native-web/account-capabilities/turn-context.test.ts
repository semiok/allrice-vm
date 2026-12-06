import { randomUUID } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createGuestTurnContext } from './turn-context.js';
import {
  accountTurnBindingPending,
  accountTurnContextReceipts,
  accountTurnProtocolUnconfirmed,
  type AccountTurnBindingPending,
  type AccountTurnDispatch,
  type AccountTurnPrep,
} from './turn-context-wire.js';

function fixture() {
  const agent = { session: { id: 'session' } } as Agent;
  const turn = new AbortController();
  const lifetime = new AbortController();
  const context = { agent, scope: agent, signal: turn.signal };
  const receipts = accountTurnContextReceipts(z);
  const value = receipts.prep.parse({
    sessionBinding: {
      binding: {
        organizationId: randomUUID(),
        personId: randomUUID(),
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        vmId: randomUUID(),
        threadId: randomUUID(),
        cwd: '/work',
        nativeWorkspaceId: 'native',
        nativeSessionId: 'session',
        parentNativeSessionId: null,
        preset: {
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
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
  });
  const dispatchValue = receipts.dispatch.parse({
    sessionBinding: {
      binding: value.sessionBinding.binding,
      peerEmployeeIds: value.sessionBinding.peerEmployeeIds,
    },
    modelRoute: { ...value.modelRoute!, model: 'changed' },
  });
  const readPrep = vi.fn<
    (
      id: string,
      signal: AbortSignal,
    ) => Promise<
      | AccountTurnPrep
      | AccountTurnBindingPending
      | typeof accountTurnProtocolUnconfirmed
    >
  >(async () => value);
  const readDispatch = vi.fn<
    (
      id: string,
      signal: AbortSignal,
    ) => Promise<AccountTurnDispatch | undefined>
  >(async () => dispatchValue);
  const readLegacyBinding = vi.fn(async () => ({
    binding: value.sessionBinding.binding,
    supportsTurnContext: true as const,
  }));
  const authority = createGuestTurnContext({
    lifetime: lifetime.signal,
    eligible: (subject) => subject === agent,
    assertBinding: vi.fn(),
    readPrep,
    readDispatch,
    readLegacyBinding,
  });
  return {
    agent,
    context,
    value,
    dispatchValue,
    turn,
    lifetime,
    authority,
    readPrep,
    readDispatch,
    readLegacyBinding,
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

it('preserves an unresolved vocational projection and requires a model decision', () => {
  const { value } = fixture();
  const receipts = accountTurnContextReceipts(z);
  const older = {
    ...value,
    sessionBinding: { ...value.sessionBinding, vocational: undefined },
  };
  expect(receipts.prep.parse(older).sessionBinding.vocational).toBeUndefined();
  expect(
    receipts.prep.safeParse({ ...older, modelRoute: undefined }).success,
  ).toBe(false);
});

it('reads the dispatch route after native configuration and fences only that request', async () => {
  const f = fixture();
  await f.authority.withPrep(f.context, async () => {
    expect(f.authority.finishesDispatchBinding(f.agent, f.turn.signal)).toBe(
      false,
    );
  });
  await f.authority.withDispatch(
    f.agent,
    f.turn.signal,
    async () => {
      expect(f.readDispatch).not.toHaveBeenCalled();
      expect(f.authority.finishesDispatchBinding(f.agent, f.turn.signal)).toBe(
        true,
      );
      expect(
        f.authority.finishesDispatchBinding(
          f.agent,
          new AbortController().signal,
        ),
      ).toBe(false);
      f.readDispatch.mockResolvedValueOnce({
        ...f.dispatchValue,
        modelRoute: {
          ...f.value.modelRoute!,
          model: 'selected while configuring',
        },
      });
      return 'original';
    },
    (config, route) => {
      expect(config).toBe('original');
      expect(route?.model).toBe('selected while configuring');
      expect(f.authority.finishesDispatchBinding(f.agent, f.turn.signal)).toBe(
        false,
      );
    },
  );
  expect(f.authority.finishesDispatchBinding(f.agent, f.turn.signal)).toBe(
    false,
  );
  expect(f.readDispatch).toHaveBeenCalledOnce();
  expect(f.readLegacyBinding).not.toHaveBeenCalled();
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
            async () => 'configured',
            resume,
            owner.signal,
          );
    await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
    owner.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(resume).not.toHaveBeenCalled();
    expect(f.turn.signal.aborted).toBe(false);
    expect(f.lifetime.signal.aborted).toBe(false);
  },
);

it.each(['prep', 'dispatch'] as const)(
  'checks retirement between the %s response and delivering it to the native callback',
  async (phase) => {
    const f = fixture();
    const owner = new AbortController();
    const reason = Error('owner retired after the response');
    const reader = phase === 'prep' ? f.readPrep : f.readDispatch;
    let deliver!: () => void;
    function waitForDelivery<T>(receipt: T) {
      return new Promise<T>((resolve) => {
        deliver = () => resolve(receipt);
      });
    }
    if (phase === 'prep')
      f.readPrep.mockImplementationOnce(() => waitForDelivery(f.value));
    else
      f.readDispatch.mockImplementationOnce(() =>
        waitForDelivery(f.dispatchValue),
      );
    const publish = vi.fn();
    const pending =
      phase === 'prep'
        ? f.authority.withPrep(f.context, publish, owner.signal)
        : f.authority.withDispatch(
            f.agent,
            f.turn.signal,
            async () => 'configured',
            publish,
            owner.signal,
          );
    await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
    deliver();
    owner.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(publish).not.toHaveBeenCalled();
  },
);

it('waits for a pending A2 binding before handing off to the separate model read', async () => {
  const f = fixture();
  vi.useFakeTimers();
  const finish = vi.fn();
  try {
    f.readDispatch.mockResolvedValueOnce(undefined);
    f.readLegacyBinding.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                binding: f.value.sessionBinding.binding,
                supportsTurnContext: true,
              }),
            5_000,
          ),
        ),
    );
    const pending = f.authority.withDispatch(
      f.agent,
      f.turn.signal,
      async () => 'configured',
      finish,
    );
    await vi.advanceTimersByTimeAsync(3_001);
    expect(f.readLegacyBinding).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    await pending;
    expect(finish).toHaveBeenCalledExactlyOnceWith('configured', undefined);
  } finally {
    vi.useRealTimers();
  }

  f.readDispatch.mockRejectedValueOnce(Error('D_ENTRY_ACCOUNT_GUEST_REVOKED'));
  finish.mockClear();
  await expect(
    f.authority.withDispatch(
      f.agent,
      f.turn.signal,
      async () => 'old model',
      finish,
    ),
  ).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  expect(f.readLegacyBinding).toHaveBeenCalledOnce();
  expect(finish).not.toHaveBeenCalled();
});

it('waits for pending prep before starting the independent model selection', async () => {
  const f = fixture();
  const assemble = vi.fn(async (model: unknown) => {
    expect(model).toBeUndefined();
    expect(f.authority.prepFor(f.context)).toEqual(accountTurnBindingPending);
  });
  vi.useFakeTimers();
  try {
    f.readPrep.mockResolvedValueOnce(accountTurnBindingPending);
    f.readLegacyBinding.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                binding: f.value.sessionBinding.binding,
                supportsTurnContext: true,
              }),
            5_000,
          ),
        ),
    );
    const prepared = f.authority.withPrep(f.context, assemble);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(f.readLegacyBinding).toHaveBeenCalledOnce();
    expect(assemble).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    await prepared;
    expect(assemble).toHaveBeenCalledExactlyOnceWith(undefined);
  } finally {
    vi.useRealTimers();
  }
});

it('links the old assembly reads to the same model owner after fallback', async () => {
  const f = fixture();
  const owner = new AbortController();
  const reason = Error('old assembly read retired');
  f.readPrep.mockResolvedValueOnce(accountTurnBindingPending);
  await expect(
    f.authority.withPrep(
      f.context,
      async () => {
        const active = f.authority.assemblyReadSignal(f.context);
        if (!active) throw Error('Missing fallback assembly read signal');
        const read = new Promise<never>((_, reject) =>
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          }),
        );
        owner.abort(reason);
        await read;
      },
      owner.signal,
    ),
  ).rejects.toBe(reason);
  expect(f.turn.signal.aborted).toBe(false);
  expect(f.authority.assemblyReadSignal(f.context)).toBeUndefined();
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

it('limits an older Worker observation to the root that made it', async () => {
  const f = fixture();
  const other = { session: { id: 'other' } } as Agent;
  const otherSignal = new AbortController().signal;
  const legacy = vi.fn(async () => ({
    binding: { ...f.value.sessionBinding.binding, nativeSessionId: 'other' },
  }));
  const authority = createGuestTurnContext({
    lifetime: f.lifetime.signal,
    eligible: () => true,
    assertBinding: vi.fn(),
    readPrep: async (id) =>
      id === 'other' ? accountTurnProtocolUnconfirmed : f.value,
    readDispatch: f.readDispatch,
    readLegacyBinding: legacy,
  });
  const configure = async () => 'configured';
  const finish = vi.fn();
  await authority.withPrep(f.context, configure);
  await authority.withPrep(
    { agent: other, scope: other, signal: otherSignal },
    configure,
  );
  await authority.withDispatch(f.agent, f.turn.signal, configure, finish);
  expect(f.readDispatch).toHaveBeenCalledOnce();
  await authority.withDispatch(other, otherSignal, configure, finish);
  expect(f.readDispatch).toHaveBeenCalledOnce();
  expect(legacy).toHaveBeenCalledWith('other', expect.any(AbortSignal));
});

it('keeps the fast protocol after an ambiguous error from a current Host', async () => {
  const f = fixture();
  f.readPrep.mockResolvedValueOnce(accountTurnProtocolUnconfirmed);
  const assemble = vi.fn();
  await expect(f.authority.withPrep(f.context, assemble)).rejects.toThrow(
    'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
  );
  expect(f.readLegacyBinding).toHaveBeenCalledOnce();
  expect(assemble).not.toHaveBeenCalled();
  await f.authority.withDispatch(
    f.agent,
    f.turn.signal,
    async () => '',
    vi.fn(),
  );
  expect(f.readDispatch).toHaveBeenCalledOnce();
});
