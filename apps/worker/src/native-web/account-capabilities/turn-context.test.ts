import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { MessageId } from '@deepseek-ai/dsh-llm/brand';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createGuestTurnContext } from './turn-context.js';
import { readAccountGuestSessionBinding } from './guest-control.js';
import { accountModelReadTimeoutMs } from './model-wire.js';
import {
  accountTurnBindingPending,
  accountTurnContextReceipts,
  accountTurnPreparationCapability,
  accountTurnPreparationWire,
  accountTurnProtocolUnconfirmed,
  type AccountTurnBindingPending,
  type AccountTurnCandidate,
  type AccountTurnDispatch,
  type AccountTurnPrep,
} from './turn-context-wire.js';

function fixture(modelSelection = false) {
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
  const readClaimBinding = vi.fn(async () => value.sessionBinding.binding);
  const watchBinding = vi.fn();
  const assertCarrier = vi.fn();
  const authority = createGuestTurnContext({
    lifetime: lifetime.signal,
    modelSelection,
    eligible: (subject) => subject === agent,
    assertBinding: vi.fn(),
    assertCarrier,
    watchBinding,
    readPrep,
    readDispatch,
    readLegacyBinding,
    readClaimBinding,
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
    readClaimBinding,
    assertCarrier,
    watchBinding,
  };
}

type Fixture = ReturnType<typeof fixture>;
type NativeInput = Parameters<Fixture['authority']['claim']>[1];

function candidate(f: Fixture) {
  return {
    locator: {
      sessionId: f.agent.session.id,
      scopeId: randomUUID(),
      requestId: randomUUID(),
    },
    preparation: { ...f.value, modelRoute: null },
  } satisfies AccountTurnCandidate;
}

function nativeInput(candidate: AccountTurnCandidate): NativeInput {
  const { locator } = candidate;
  return {
    id: randomUUID(),
    source: {
      kind: 'user',
      rpcId: locator.requestId,
      principal: {
        kind: 'allrice-d-entry',
        scopeId: locator.scopeId,
        ...('authority' in candidate && { managedTurn: 2 }),
      },
    },
  } as NativeInput;
}

async function claim(
  f: Fixture,
  pushed: AccountTurnCandidate,
  turn = 1,
  advisories: readonly NativeInput[] = [],
) {
  const message = nativeInput(pushed);
  f.authority.stage(f.agent, pushed, f.lifetime.signal);
  f.authority.inserted(f.agent, message);
  f.authority.claim(f.agent, message, turn);
  await f.authority.withPrep(f.context, async (model) =>
    expect(model).toBe(pushed.preparation.modelRoute),
  );
  f.authority.enter(f.agent, turn, f.turn.signal, [message, ...advisories]);
  return message;
}

function dispatch(f: Fixture, configure = async () => 'configured') {
  return f.authority.withDispatch(
    f.agent,
    f.turn.signal,
    configure,
    (config, model) => ({ config, model }),
  );
}

it('replaces the two reverse reads on an exact native turn and attaches its receipt only on adoption', async () => {
  const legacy = fixture();
  await legacy.authority.withPrep(legacy.context, async () => {});
  await dispatch(legacy);
  expect(legacy.readPrep).toHaveBeenCalledOnce();
  expect(legacy.readDispatch).toHaveBeenCalledOnce();

  const f = fixture();
  const pushed = candidate(f);
  const message = await claim(f, pushed);
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
  await expect(dispatch(f)).resolves.toEqual({
    config: 'configured',
    model: null,
  });
  expect(f.readPrep).not.toHaveBeenCalled();
  expect(f.readDispatch).not.toHaveBeenCalled();
  expect(f.readLegacyBinding).not.toHaveBeenCalled();
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
  f.authority.recordAdoption(
    f.agent,
    { ...message, id: nativeInput(pushed).id },
    13,
  );
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
  f.authority.recordAdoption(f.agent, message, 14);
  expect(f.authority.receipt(f.agent, f.turn.signal)).toEqual({
    ...pushed.locator,
    messageId: message.id,
    turn: 1,
    sequence: 14,
  });
  expect(
    f.authority.receipt(f.agent, new AbortController().signal),
  ).toBeUndefined();
  await dispatch(f);
  expect(f.readDispatch).toHaveBeenCalledOnce();
});

function managedCandidate(f: Fixture) {
  const { personId, organizationId, vmId } = f.value.sessionBinding.binding;
  return accountTurnPreparationWire(z).candidate.parse({
    ...candidate(f),
    preparation: f.value,
    authority: {
      taskId: randomUUID(),
      loginSessionId: randomUUID(),
      employeeRevision: 2,
      employeeVersionId: randomUUID(),
      route: { connectionId: randomUUID(), pickerRevision: 7 },
      carrier: {
        version: 2,
        host: {
          personId,
          organizationId,
          vmId,
          instanceId: randomUUID(),
          generation: randomUUID(),
          leaseEpoch: 1,
        },
        jobId: 'fixture',
        worker: randomUUID(),
        adapterId: 'a'.repeat(64),
        carrier: randomUUID(),
        offer: 'a'.repeat(43),
      },
    },
  });
}

it('uses one adopted occurrence across two separately consumed selectable-model steps', async () => {
  const f = fixture(true);
  const staged = managedCandidate(f);
  const time: NativeInput = {
    id: MessageId(randomUUID()),
    // The shipped time-context plugin extends DSH's source registry at runtime.
    source: {
      kind: 'time-context',
      form: 'snapshot',
      sections: [{ name: 'time-context', text: 'Current time' }],
    } as unknown as NativeInput['source'],
  };
  const message = await claim(f, staged, 1, [time]);
  expect(f.readClaimBinding).toHaveBeenCalledOnce();
  const selected = f.value.modelRoute!;
  const invocation = (step: number) =>
    f.authority.withDispatch(
      f.agent,
      f.turn.signal,
      async () => selected,
      (_config, route) => route,
      undefined,
      true,
      { turn: 1, step },
    );
  const take = (step: number, model = selected) =>
    f.authority.takeManagedReceipt(
      f.agent,
      f.turn.signal,
      { turn: 1, step },
      model,
    );

  await expect(invocation(1)).resolves.toEqual(selected);
  expect(() => take(1)).toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  f.authority.recordAdoption(f.agent, message, 14);
  expect(() => take(2)).toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  expect(() => take(1, { ...selected, reasoningEffort: 'low' })).toThrow();
  const receipt = take(1);
  expect(receipt?.locator).toMatchObject({
    messageId: message.id,
    turn: 1,
    sequence: 14,
  });
  expect(() => take(1)).toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  const picker = { connectionId: randomUUID(), pickerRevision: 8 };
  const replacement = f.dispatchValue.modelRoute!;
  f.readPrep.mockResolvedValue({
    ...f.value,
    modelRoute: replacement,
    picker,
    sessionBinding: {
      ...f.value.sessionBinding,
      vocational: ['current-skill'],
    },
  });
  f.readDispatch.mockResolvedValue({ ...f.dispatchValue, picker });
  const prepare = () =>
    f.authority.withPrep(f.context, async (model) => {
      expect(model).toEqual(replacement);
      const projected = f.authority.prepFor(f.context);
      expect(projected).toMatchObject({
        sessionBinding: { vocational: ['current-skill'] },
      });
    });
  await prepare();
  f.authority.enter(f.agent, 1, f.turn.signal, [time]);
  await expect(invocation(2)).resolves.toEqual(replacement);
  expect(() => take(2)).toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  expect(take(2, replacement)).toEqual({
    locator: receipt?.locator,
    modelChoice: { ...picker, reasoningEffort: replacement.reasoningEffort },
  });
  await expect(invocation(2)).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  await prepare();
  f.readDispatch.mockResolvedValueOnce({
    ...f.dispatchValue,
    picker: { ...picker, pickerRevision: 9 },
  });
  await expect(invocation(3)).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  await prepare();
  await invocation(3);
  f.assertCarrier.mockImplementation(() => {
    throw Error('retired carrier');
  });
  expect(() => take(3, replacement)).toThrow('retired carrier');
  expect(f.watchBinding).toHaveBeenCalledWith(f.value.sessionBinding.binding);
  expect(f.readPrep).toHaveBeenCalledWith(
    f.agent.session.id,
    expect.any(AbortSignal),
    undefined,
    true,
  );
  expect(f.readDispatch).toHaveBeenCalledWith(
    f.agent.session.id,
    expect.any(AbortSignal),
    true,
    true,
  );
  expect(f.readLegacyBinding).not.toHaveBeenCalled();

  f.assertCarrier.mockImplementation(() => {});
  f.authority.enter(f.agent, 1, f.turn.signal, [nativeInput(candidate(f))]);
  await invocation(4);
  expect(f.readDispatch).toHaveBeenLastCalledWith(
    f.agent.session.id,
    expect.any(AbortSignal),
    true,
  );
  expect(take(4)).toBeUndefined();
});

it.each([
  'exact',
  'missing start',
  'wrong occurrence',
  'picker changed',
] as const)(
  'consumes a native retry only with the current start and unchanged choice (%s)',
  async (scenario) => {
    const f = fixture(true);
    const staged = managedCandidate(f);
    if (!('authority' in staged)) throw Error('Missing managed authority');
    const message = await claim(f, staged);
    const selected = f.value.modelRoute!;
    const position = { turn: 1, step: 1 };
    const dispatch = (signal = f.turn.signal) =>
      f.authority.withDispatch(
        f.agent,
        signal,
        async () => selected,
        (_config, route) => route,
        undefined,
        true,
        position,
      );
    const take = (id: string) =>
      f.authority.takeManagedReceipt(
        f.agent,
        f.turn.signal,
        { ...position, id },
        selected,
      );
    await dispatch();
    f.authority.recordAdoption(f.agent, message, 14);
    const first = take('first-opening');
    await expect(dispatch()).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    const failure = { code: 'TRANSPORT', message: 'An exact failed attempt' };
    const error = {
      agent: f.agent,
      signal: f.turn.signal,
      ...position,
      provider: selected.provider,
      failure,
    };
    const next = vi.fn(async () => ({ kind: 'retry' as const }));
    await expect(
      f.authority.withManagedRetry(error, next),
    ).resolves.toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    f.authority.recordManagedFailure(
      f.agent,
      f.turn.signal,
      { ...position, id: 'wrong-opening' },
      failure,
    );
    await expect(
      f.authority.withManagedRetry(error, next),
    ).resolves.toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    f.authority.recordManagedFailure(
      f.agent,
      f.turn.signal,
      { ...position, id: 'first-opening' },
      failure,
    );
    await expect(
      f.authority.withManagedRetry(
        {
          ...error,
          failure: { ...failure, message: 'Another failed attempt' },
        },
        next,
      ),
    ).resolves.toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    const retry = { ...position, retry: 1, retryId: randomUUID() };
    next.mockImplementationOnce(async () => {
      f.authority.observeRetry(f.agent, {
        seq: 40,
        type: 'llm/retry',
        data: { ...retry, provider: selected.provider, failure },
      } as SessionEvent);
      if (scenario !== 'missing start')
        f.authority.observeRetry(f.agent, {
          seq: 41,
          type: 'llm/retry-started',
          data:
            scenario === 'wrong occurrence' ? { ...retry, retry: 2 } : retry,
        } as SessionEvent);
      return { kind: 'retry' };
    });
    const allowed = scenario === 'exact' || scenario === 'picker changed';
    await expect(f.authority.withManagedRetry(error, next)).resolves.toEqual(
      allowed ? { kind: 'retry' } : undefined,
    );
    await expect(dispatch(new AbortController().signal)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_GUEST_REVOKED',
    );
    const picker = staged.authority.route!;
    f.readDispatch.mockResolvedValue({
      ...f.dispatchValue,
      modelRoute: selected,
      picker:
        scenario === 'picker changed'
          ? { ...picker, pickerRevision: picker.pickerRevision! + 1 }
          : picker,
    });
    if (scenario === 'exact') {
      await expect(dispatch()).resolves.toEqual(selected);
      expect(() => f.authority.assertManagedRetryRoute(f.agent)).toThrow(
        'D_ENTRY_ACCOUNT_GUEST_REVOKED',
      );
      expect(() => take('first-opening')).toThrow(
        'D_ENTRY_ACCOUNT_GUEST_REVOKED',
      );
      expect(take('second-opening')).toEqual(first);
      expect(() => take('second-opening')).toThrow(
        'D_ENTRY_ACCOUNT_GUEST_REVOKED',
      );
    } else
      await expect(dispatch()).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    await expect(dispatch()).rejects.toThrow('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  },
);

const readConfig = {
  host: {
    personId: randomUUID(),
    organizationId: randomUUID(),
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  },
  secret: 'session-fixture',
  reverseOrigin: 'http://127.0.0.1:1',
  egressCapability: 'session-fixture',
};
const frozen = () =>
  new Response(null, {
    status: 503,
    headers: { 'x-allrice-account-retry': 'a2-write-frozen' },
  });

it('joins concurrent frozen reads of the exact authorization and keeps caller cancellation local', async () => {
  const owner = new AbortController();
  const first = new AbortController();
  const second = new AbortController();
  let respond!: (reply: Response) => void;
  const reply = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => reply)
    .mockImplementation(async (_url, init) => {
      const { args } = JSON.parse(String(init?.body));
      return Response.json({
        binding: { nativeSessionId: args.id },
        peerEmployeeIds: args.peers ?? [],
      });
    });
  const session = 'shared-session';
  const peer = randomUUID();
  const one = readAccountGuestSessionBinding(
    readConfig,
    owner.signal,
    session,
    first.signal,
  );
  const two = readAccountGuestSessionBinding(
    readConfig,
    owner.signal,
    session,
    second.signal,
  );
  const stopped = Error('only the first caller cancelled');
  try {
    expect(fetch).toHaveBeenCalledOnce();
    first.abort(stopped);
    respond(frozen());
    await expect(one).rejects.toBe(stopped);
    await expect(
      readAccountGuestSessionBinding(
        readConfig,
        owner.signal,
        session,
        second.signal,
        [peer],
      ),
    ).resolves.toMatchObject({ peerEmployeeIds: [peer] });
    await expect(two).resolves.toMatchObject({
      binding: { nativeSessionId: session },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
  } finally {
    owner.abort();
    await Promise.allSettled([one, two]);
    fetch.mockRestore();
  }
});

it('ends a permanent write freeze at the original reverse-read deadline even for late joiners', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => frozen());
  const owner = new AbortController();
  const caller = new AbortController();
  const read = () =>
    readAccountGuestSessionBinding(
      readConfig,
      owner.signal,
      'frozen-session',
      caller.signal,
    );
  try {
    const first = expect(read()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(accountModelReadTimeoutMs - 1);
    const second = expect(read()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    const count = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(accountModelReadTimeoutMs);
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(caller.signal.aborted).toBe(false);
    expect(owner.signal.aborted).toBe(false);
  } finally {
    owner.abort();
    fetch.mockRestore();
    vi.useRealTimers();
  }
});

it('requires a probe issued after the caller joined even when the preceding successful reply is still in flight', async () => {
  const owner = new AbortController();
  let respond!: (reply: Response) => void;
  const oldReply = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => oldReply)
    .mockResolvedValueOnce(Response.json({ code: 'DENIED' }, { status: 403 }));
  const session = 'revoked-after-first-probe';
  const read = () =>
    readAccountGuestSessionBinding(
      readConfig,
      owner.signal,
      session,
      new AbortController().signal,
    );
  const old = read();
  const fresh = read();
  const denied = expect(fresh).rejects.toMatchObject({ code: 'DENIED' });
  try {
    expect(fetch).toHaveBeenCalledOnce();
    respond(
      Response.json({
        binding: { nativeSessionId: session },
        peerEmployeeIds: [],
      }),
    );
    await expect(old).resolves.toMatchObject({
      binding: { nativeSessionId: session },
    });
    await denied;
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    owner.abort();
    await Promise.allSettled([old, fresh]);
    fetch.mockRestore();
  }
});

it('rejects a durable v2 input whose candidate is missing', async () => {
  const f = fixture(true);
  const message = nativeInput(candidate(f));
  const managed = {
    ...message,
    source: {
      ...message.source,
      principal: { kind: 'allrice-d-entry', managedTurn: 2 },
    },
  } as NativeInput;
  f.authority.claim(f.agent, managed, 1);
  await expect(f.authority.withPrep(f.context, async () => {})).rejects.toThrow(
    'D_ENTRY_ACCOUNT_TURN_PREPARATION_MISSING',
  );
  expect(() =>
    f.authority.takeManagedReceipt(
      f.agent,
      f.turn.signal,
      { turn: 1, step: 1 },
      f.value.modelRoute!,
    ),
  ).toThrow('D_ENTRY_ACCOUNT_TURN_PREPARATION_MISSING');
  expect(f.readPrep).not.toHaveBeenCalled();
  expect(f.readLegacyBinding).not.toHaveBeenCalled();
});

it('keeps the exact managed occurrence past the former TTL and through a delayed claim', async () => {
  const f = fixture(true);
  const pushed = managedCandidate(f);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    expect(f.authority.stage(undefined, pushed, f.lifetime.signal)).toBe(true);
    const message = nativeInput(pushed);
    clock.mockReturnValue(7_500);
    f.authority.inserted(f.agent, message);
    // An offer cleanup can only drop an uninserted candidate.
    f.authority.drop(pushed.locator);
    clock.mockReturnValue(20_000);
    f.authority.claim(f.agent, message, 1);
    await f.authority.verifyClaim(f.agent, 1, f.turn.signal);
    const assemble = vi.fn(async () => {});
    await f.authority.withPrep(f.context, assemble);
    expect(assemble).toHaveBeenCalledExactlyOnceWith(f.value.modelRoute);
    expect(f.readClaimBinding).toHaveBeenCalledExactlyOnceWith(
      pushed.locator,
      expect.any(AbortSignal),
    );
    expect(f.readPrep).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it.each([
  'D_ENTRY_ACCOUNT_GUEST_REVOKED',
  'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
])('fails closed on claim revalidation with %s', async (code) => {
  const f = fixture(true);
  const pushed = managedCandidate(f);
  const message = nativeInput(pushed);
  f.authority.stage(f.agent, pushed, f.lifetime.signal);
  f.authority.inserted(f.agent, message);
  f.authority.claim(f.agent, message, 1);
  f.readClaimBinding.mockRejectedValueOnce(Error(code));
  const assemble = vi.fn(async () => {});
  await expect(f.authority.withPrep(f.context, assemble)).rejects.toThrow(code);
  expect(assemble).not.toHaveBeenCalled();
  expect(f.readPrep).not.toHaveBeenCalled();
});

it('refuses to transfer an inserted occurrence to a different native message', async () => {
  const f = fixture(true);
  const pushed = managedCandidate(f);
  f.authority.stage(f.agent, pushed, f.lifetime.signal);
  f.authority.inserted(f.agent, nativeInput(pushed));
  f.authority.claim(f.agent, nativeInput(pushed), 1);
  await expect(
    f.authority.verifyClaim(f.agent, 1, f.turn.signal),
  ).rejects.toThrow('D_ENTRY_ACCOUNT_TURN_BINDING_MISMATCH');
  expect(f.readClaimBinding).not.toHaveBeenCalled();
});

it('checks picker changes after native ACK and after configuration on a selectable root', async () => {
  const f = fixture(true);
  const pushed = candidate(f);
  const message = nativeInput(pushed);
  f.authority.stage(f.agent, pushed, f.lifetime.signal);
  const selected = {
    ...f.dispatchValue.modelRoute!,
    model: 'selected after ACK',
  };
  f.readPrep.mockResolvedValueOnce({ ...f.value, modelRoute: selected });
  f.authority.claim(f.agent, message, 1);
  await f.authority.withPrep(f.context, async (route) =>
    expect(route).toBe(selected),
  );
  f.authority.enter(f.agent, 1, f.turn.signal, [message]);
  await expect(
    dispatch(f, async () => {
      // The product picker persists the new revision without editing the
      // Guest's projection. The current reverse read must see the new route.
      f.readDispatch.mockResolvedValueOnce(f.dispatchValue);
      return 'reconfigured';
    }),
  ).resolves.toEqual({
    config: 'reconfigured',
    model: f.dispatchValue.modelRoute,
  });
  expect(f.readPrep).toHaveBeenCalledOnce();
  expect(f.readDispatch).toHaveBeenCalledOnce();
  f.authority.recordAdoption(f.agent, message, 14);
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
});

it('stages a cold root and binds it to the exact Agent only when native DSH claims the occurrence', async () => {
  const f = fixture();
  const pushed = candidate(f);
  expect(f.authority.stage(undefined, pushed, f.lifetime.signal)).toBe(true);
  const message = nativeInput(pushed);
  await f.authority.withPrep(f.context, async () => {});
  expect(f.readPrep).toHaveBeenCalledOnce();
  f.authority.claim(f.agent, message, 1);
  await f.authority.withPrep(f.context, async (model) =>
    expect(model).toBeNull(),
  );
  f.authority.enter(f.agent, 1, f.turn.signal, [message]);
  expect(f.readPrep).toHaveBeenCalledOnce();
  await expect(dispatch(f)).resolves.toEqual({
    config: 'configured',
    model: null,
  });
  expect(f.readDispatch).not.toHaveBeenCalled();
});

it('does not carry preparation to an adjacent turn, a different Agent, or an unclaimed message', async () => {
  const f = fixture();
  const previous = candidate(f);
  const message = await claim(f, previous);
  await dispatch(f);
  f.authority.recordAdoption(f.agent, message, 14);
  f.authority.finishTurn(f.agent, 1);
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
  const next = candidate(f);
  f.authority.stage(f.agent, next, f.lifetime.signal);
  f.authority.claim(f.agent, message, 2);
  await f.authority.withPrep(
    { ...f.context, signal: new AbortController().signal },
    async () => {},
  );
  expect(f.readPrep).toHaveBeenCalledOnce();
  const otherAgent = { ...f.agent } as Agent;
  f.authority.claim(otherAgent, nativeInput(next), 2);
  await f.authority.withPrep(
    { ...f.context, signal: new AbortController().signal },
    async () => {},
  );
  expect(f.readPrep).toHaveBeenCalledTimes(2);
});

it('joins caller cancellation and forgets the occurrence with a replaced Guest generation', async () => {
  const f = fixture();
  const pushed = candidate(f);
  const message = await claim(f, pushed);
  const reason = Error('caller cancelled');
  await expect(
    dispatch(f, async () => {
      f.turn.abort(reason);
      return 'configured';
    }),
  ).rejects.toBe(reason);
  f.authority.recordAdoption(f.agent, message, 14);
  expect(f.authority.receipt(f.agent, f.turn.signal)).toBeUndefined();
  expect(f.readDispatch).not.toHaveBeenCalled();
  f.lifetime.abort(Error('generation replaced'));
  expect(() => f.authority.stage(f.agent, pushed, f.lifetime.signal)).toThrow(
    'generation replaced',
  );
  const replacement = fixture();
  replacement.authority.claim(replacement.agent, message, 1);
  await replacement.authority.withPrep(replacement.context, async () => {});
  expect(replacement.readPrep).toHaveBeenCalledOnce();
});

it('accepts an older authenticated prove response and rejects an ambiguous version or staged receipt', () => {
  const { proof, staged, candidate: schema } = accountTurnPreparationWire(z);
  expect(proof.parse({ host: {} }).turnPreparation).toBeUndefined();
  expect(
    proof.parse({ turnPreparation: accountTurnPreparationCapability })
      .turnPreparation,
  ).toBe(accountTurnPreparationCapability);
  expect(proof.safeParse({ turnPreparation: 'unknown' }).success).toBe(false);
  expect(staged.safeParse({ staged: true }).success).toBe(false);
  expect(
    schema.safeParse({ ...candidate(fixture()), messageId: 'not-yet-adopted' })
      .success,
  ).toBe(false);
});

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

it('reads the admitted Team intent after a pending first read recovers the binding', async () => {
  const f = fixture();
  const value = {
    ...f.value,
    teamIntent: {
      rootSessionId: f.agent.session.id,
      enabled: true as const,
      grantEpoch: randomUUID(),
      preferenceRevision: 2,
    },
  };
  const assemble = vi.fn(async (model: unknown) => {
    expect(model).toEqual(value.modelRoute);
    expect(f.authority.prepFor(f.context)).toEqual(value);
  });
  vi.useFakeTimers();
  try {
    f.readPrep
      .mockResolvedValueOnce({ ...accountTurnBindingPending })
      .mockResolvedValueOnce(value);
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
    expect(assemble).toHaveBeenCalledExactlyOnceWith(value.modelRoute);
    expect(f.readPrep).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('blocks assembly when the current Worker still cannot read the admitted intent', async () => {
  const f = fixture();
  const assemble = vi.fn();
  f.readPrep.mockResolvedValue({ ...accountTurnBindingPending });
  await expect(f.authority.withPrep(f.context, assemble)).rejects.toThrow(
    'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
  );
  expect(f.readPrep).toHaveBeenCalledTimes(2);
  expect(assemble).not.toHaveBeenCalled();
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
    readClaimBinding: f.readClaimBinding,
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
