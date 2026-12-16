import type { Sql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer, request, ServerResponse } from 'node:http';
import { zstdCompressSync } from 'node:zlib';
import { Agent, buildConnector } from 'undici';
import {
  createAssistantMessage,
  createToolResultMessage,
  LlmError,
  ProviderRequestId,
  ToolCallId,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  ModelGatewayError,
  MODEL_BRAND_MEDIA_MEMORY_FIELD,
  MODEL_BRAND_MEDIA_MEMORY_HEADER,
  MODEL_GATEWAY_CONTRACT_VERSION,
} from './contract.ts';
import { createModelGateway } from './gateway.ts';
import { runGatewayAdmission } from './admission.ts';
import { createDshGatewayProvider } from './dsh-provider.ts';
import type {
  GatewayProvider,
  ModelCallBinding,
  ModelGatewayAuthority,
} from './contract.ts';
import {
  registerModelDispatchRetryBudget,
  withGatewayAuthTransaction,
} from './transport.ts';
import { createOwnedModelTransport } from './owned-transport.ts';
import { DEEPSEEK_CHAT_URL, DEEPSEEK_RESPONSES_URL } from './deepseek-api.ts';
import { OPENAI_RESPONSES_URL } from './openai-responses.ts';
import {
  closeServer,
  deferred,
  FixtureStore,
  FixtureAdmission,
  freshCall,
  gatewayFixture,
  listen,
  modelBinding,
  nativeProviderFixture,
  nativeFailure,
  upstreamFixture,
} from './gateway.fixture.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps an unfinished permit at close until the exact Gateway transport is stopped', async () => {
  const admission = new FixtureAdmission();
  const store = new FixtureStore();
  const binding = modelBinding();
  const ownerId = randomUUID();
  const proof = vi
    .fn()
    .mockRejectedValueOnce(new ModelGatewayError('AUTHORIZATION_DENIED'))
    .mockResolvedValue('exact closed dispatcher');
  const settle = vi.spyOn(store, 'reconcileOwner');
  const recover = vi.fn(
    async (permit: Parameters<typeof admission.finish>[0]) => {
      admission.failFinish = false;
      await admission.finish(permit);
    },
  );
  const classify = vi.fn();
  const gateway = createModelGateway({
    ownerId,
    store,
    provider: {
      classify,
      stream: vi.fn(() => {
        throw Error('provider must stay idle');
      }),
    },
    authority: {
      async assertCall() {},
      async authorizeUsage() {
        return {
          personId: binding.vm.personId,
          organizationId: binding.vm.organizationId,
        };
      },
      async confirmOwnerStopped() {
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      },
    },
    admission: { ...admission.injection, recoverStoppedPermit: recover },
    confirmTransportStopped: proof,
  });
  const signal = AbortSignal.timeout(2000);
  const issue = vi.fn(async () => 'joined reference');
  try {
    admission.failFinish = true;
    await expect(
      gateway.issueReference!(binding, signal, issue),
    ).rejects.toMatchObject({
      code: 'LEDGER_UNAVAILABLE',
    });
    const [permit] = admission.finishCalls;
    await expect(gateway.close()).rejects.toMatchObject({
      code: 'LEDGER_UNAVAILABLE',
    });
    await expect(gateway.reconcileClosedOwner!(signal)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(recover).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(admission.records.has(permit!)).toBe(true);

    await expect(gateway.reconcileClosedOwner!(signal)).resolves.toBe(0);
    await expect(gateway.close()).resolves.toBeUndefined();
    expect(recover).toHaveBeenCalledExactlyOnceWith(permit, signal);
    expect(settle).toHaveBeenCalledExactlyOnceWith(
      ownerId,
      'exact closed dispatcher',
    );
    expect(admission.records.size).toBe(0);
    expect(issue).toHaveBeenCalledOnce();
    expect(classify).not.toHaveBeenCalled();
    expect(store.calls.size).toBe(0);
  } finally {
    await gateway.close().catch(() => {});
  }
});

it('releases fixture listener subscriptions after an asynchronous bind error', async () => {
  const server = createServer();
  const errorListeners = server.listeners('error');
  const listeningListeners = server.listeners('listening');
  const failure = Error('Fixture bind failed');
  vi.spyOn(server, 'listen').mockImplementation(() => {
    queueMicrotask(() => server.emit('error', failure));
    return server;
  });
  cleanup.push(() => closeServer(server));
  await expect(listen(server)).rejects.toBe(failure);
  expect(server.listeners('error')).toEqual(errorListeners);
  expect(server.listeners('listening')).toEqual(listeningListeners);
});

it('closes the fixture HTTP server when the gateway owner cannot join', async () => {
  const fixture = await gatewayFixture({
    provider: {
      classify: () => null,
      async *stream() {
        yield nativeFailure('fixture_should_not_dispatch');
      },
    },
  });
  cleanup.push(fixture.close);
  const failure = Error('Fixture owner join failed');
  vi.spyOn(fixture.gateway, 'close').mockRejectedValueOnce(failure);
  await expect(fixture.close()).rejects.toBe(failure);
  expect(fixture.server.listening).toBe(false);
});

it('joins a completed model operation without returning success after external permit withdrawal', async () => {
  const admission = new FixtureAdmission();
  const stopped = Error('activation listener lost before release');
  await expect(
    runGatewayAdmission(
      admission.injection,
      modelBinding(),
      randomUUID(),
      new AbortController().signal,
      async (_signal, activate) => {
        await activate();
        admission.records.values().next().value!.controller.abort(stopped);
        return { ok: true, value: 'completed upstream' };
      },
    ),
  ).rejects.toBe(stopped);
  expect(admission.finished).toHaveLength(1);
  expect(admission.records.size).toBe(0);
});

it.each([
  ['deepseek', DEEPSEEK_CHAT_URL, 'openai-chat-completions', 'base'],
  ['deepseek', DEEPSEEK_RESPONSES_URL, 'openai-responses', 'base'],
  ['openai', OPENAI_RESPONSES_URL, 'openai-responses', 'base'],
  ['openai', OPENAI_RESPONSES_URL, 'openai-responses', 'hosted-search'],
  ['openai', OPENAI_RESPONSES_URL, 'openai-responses', 'brand-media'],
  ['deepseek', DEEPSEEK_RESPONSES_URL, 'openai-responses', 'brand-media'],
  [
    'openai-codex',
    'https://chatgpt.com/backend-api/codex/responses',
    'openai-responses',
    'base',
  ],
] as const)(
  'forwards only approved API fields for %s %s %s %s',
  async (provider, endpoint, protocol, mode) => {
    const upstream = await upstreamFixture({ status: 400 });
    cleanup.push(upstream.close);
    const network = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (input instanceof Request && input.url === endpoint)
        return network(upstream.url + '/v1/stream', {
          ...init,
          method: input.method,
          headers: input.headers,
          signal: input.signal,
        });
      if (
        new URL(input instanceof Request ? input.url : String(input))
          .hostname !== '127.0.0.1'
      )
        throw Error('unexpected upstream');
      return network(input, init);
    });
    const wire =
      protocol === 'openai-chat-completions'
        ? { messages: [], stream_options: { include_usage: true } }
        : { input: [], store: false, instructions: 'fixture' };
    const model = 'fixture-model';
    const original = modelBinding();
    const f = await gatewayFixture({
      binding: {
        ...original,
        provider,
        model,
        native: {
          ...original.native,
          attemptKind: 'assistant',
          ...(mode === 'brand-media' && { brandMediaAi: true as const }),
        },
      },
      provider: {
        classify: () => ({ kind: 'model', protocol }),
        ...(mode !== 'base' && { hostedWebSearch: { provider, model } }),
        async *stream(_binding, _input, signal) {
          const payload = JSON.stringify({
            ...wire,
            stream: true,
            model,
            dsh_session_log: { synthetic: true },
            private_extension: true,
          });
          const compressed = provider === 'openai-codex';
          const reply = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(compressed && { 'Content-Encoding': 'zstd' }),
            },
            body: compressed
              ? new Uint8Array(zstdCompressSync(payload))
              : payload,
            signal,
          });
          await reply.text();
          yield nativeFailure('HTTP_' + reply.status);
        },
      },
    });
    cleanup.push(f.close);
    await f.collect();
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.encoding).toBe(
      provider === 'openai-codex' ? 'zstd' : undefined,
    );
    const keys = Object.keys(upstream.requests[0]!.body).sort();
    expect(keys).toEqual(
      [
        ...Object.keys(wire),
        'model',
        'stream',
        ...(mode === 'hosted-search' ? ['tools'] : []),
        ...(provider !== 'deepseek'
          ? []
          : [protocol === 'openai-responses' ? 'reasoning' : 'thinking']),
      ].sort(),
    );
    if (mode === 'hosted-search')
      expect(upstream.requests[0]!.body.tools).toEqual([
        { type: 'web_search' },
      ]);
  },
);
async function setup(
  options: Parameters<typeof upstreamFixture>[0] = {},
  store?: FixtureStore,
) {
  const upstream = await upstreamFixture(options);
  cleanup.push(() => upstream.close());
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(() => native.close());
  const gateway = await gatewayFixture({ provider: native.provider, store });
  cleanup.push(() => gateway.close());
  return { upstream, native, ...gateway };
}
async function memoryProvider(endpoint: string) {
  const native = await nativeProviderFixture(endpoint);
  cleanup.push(() => native.close());
  const owner = createOwnedModelTransport('memory-dispatch-fixture');
  cleanup.push(() => owner.close());
  return { ...native.provider, fetchOwned: owner.fetchOwned };
}

const connectionClosed = () =>
  Object.assign(new Error('fixture connection closed'), {
    code: 'CONNECTION_CLOSED',
  });

it.each([true, false])(
  'reuses one metered attempt only with owned zero-write proof (%s)',
  async (owned) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const provider = await memoryProvider(upstream.url);
    const read = vi
      .fn(async (_binding, signal: AbortSignal) => signal.throwIfAborted())
      .mockRejectedValueOnce(
        new Error('wrapped authority read', { cause: connectionClosed() }),
      );
    let fetches = 0;
    const f = await gatewayFixture({
      authority: {
        assertCall: read,
        async authorizeUsage(context) {
          return {
            personId: context.actor.id,
            organizationId: context.organizationId,
          };
        },
        async confirmOwnerStopped() {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
      },
      async prepareReferences(_binding, messages) {
        return {
          messages,
          async withCurrent(signal, _authority, dispatch) {
            signal.throwIfAborted();
            await dispatch(undefined);
          },
        };
      },
      provider: {
        ...provider,
        fetchOwned(fetch, request, init, authority) {
          if (++fetches === 1) {
            if (!owned) throw connectionClosed();
            return provider.fetchOwned(
              async () => {
                throw connectionClosed();
              },
              request,
              init,
              authority,
            );
          }
          return provider.fetchOwned(fetch, request, init, authority);
        },
      },
    });
    cleanup.push(f.close);
    const chunks = await f.collect();
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(fetches).toBe(owned ? 2 : 1);
    expect(f.store.calls.size).toBe(1);
    expect(upstream.requests).toHaveLength(owned ? 1 : 0);
    expect([...f.store.rows.values()]).toMatchObject([
      { dispatchObserved: owned },
    ]);
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: owned ? { kind: 'stop' } : { kind: 'error' },
    });
  },
);

it('preserves received text and does not dispatch again after upstream disconnects', async () => {
  const f = await setup({ hold: true, tools: true });
  const chunks: StreamChunk[] = [];
  for await (const chunk of f.adapter.stream(f.input())) {
    chunks.push(chunk);
    if (chunk.type === 'tool-call-delta')
      f.upstream.requests[0]!.response.destroy();
  }
  expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(true);
  expect(chunks.some((chunk) => chunk.type === 'tool-call-delta')).toBe(true);
  expect(chunks.at(-1)).toMatchObject({
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'CONNECTION_CLOSED',
        message: '模型连接中断。请检查当前输出，再继续对话。',
      },
    },
  });
  expect(f.upstream.requests).toHaveLength(1);
  expect([...f.store.rows.values()]).toMatchObject([
    { dispatchObserved: true },
  ]);
});

it.each([
  'current',
  'fenced',
  'expired',
  'expired on socket',
  'reference revoked after enqueue',
] as const)(
  'holds the Goal receipt through the first provider write (%s)',
  async (state) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    let wireBytes = 0;
    upstream.server.on('connection', (socket) => {
      socket.on('data', (chunk) => {
        wireBytes += chunk.byteLength;
      });
    });
    const provider = await memoryProvider(upstream.url);
    const store = new FixtureStore();
    const binding = modelBinding();
    const goal = {
      messageId: 'native-goal-message',
      receiptId: 'native-goal-receipt',
    };
    let active = true;
    store.beforeStart = async () => {
      active = state !== 'fenced';
    };
    const transaction = {} as Sql;
    const checkReferences = vi.fn();
    const reference = new AbortController();
    let loginCurrent = true;
    let loginChecks = 0;
    const withGoalDispatch = vi.fn<
      NonNullable<ModelGatewayAuthority['withGoalDispatch']>
    >(async (selected, signal, dispatch) => {
      expect(selected.native.goal).toEqual(goal);
      if (!active) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await dispatch(signal, transaction, () => {
        if (state === 'expired on socket' && ++loginChecks >= 3)
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        if (!loginCurrent) throw new ModelGatewayError('AUTHORIZATION_DENIED');
        if (state === 'reference revoked after enqueue')
          queueMicrotask(() =>
            reference.abort(new ModelGatewayError('AUTHORIZATION_DENIED')),
          );
      });
    });
    const withScheduledDispatch = vi.fn();
    const f = await gatewayFixture({
      provider,
      store,
      binding: { ...binding, native: { ...binding.native, goal } },
      async prepareReferences(_call, messages) {
        return {
          messages,
          async withCurrent(signal, _authority, dispatch, current) {
            expect(current).toBe(transaction);
            signal.throwIfAborted();
            checkReferences();
            loginCurrent = state !== 'expired';
            await dispatch(current, reference.signal);
          },
        };
      },
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        withGoalDispatch,
        withScheduledDispatch,
        async authorizeUsage(context) {
          return {
            personId: context.actor.id,
            organizationId: context.organizationId,
          };
        },
        async confirmOwnerStopped() {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
      },
    });
    cleanup.push(f.close);
    await f.collect();
    expect(withGoalDispatch).toHaveBeenCalledTimes(1);
    expect(withScheduledDispatch).not.toHaveBeenCalled();
    expect(checkReferences).toHaveBeenCalledTimes(state === 'fenced' ? 0 : 1);
    expect(upstream.requests).toHaveLength(state === 'current' ? 1 : 0);
    if (state === 'expired on socket') expect(loginChecks).toBe(3);
    if (state === 'reference revoked after enqueue') {
      expect(reference.signal.aborted).toBe(true);
      expect(wireBytes).toBe(0);
    }
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: state === 'current' },
    ]);
  },
);
it.each([
  'current',
  'login expires',
  'schedule current',
  'schedule expires',
  'schedule changes on socket',
  'follow expires',
  'follow renews',
  'goal follow renews',
  'follow renews after headers',
  'follow rollback unknown',
] as const)(
  'holds account login and follow proof through the actual first write (%s)',
  async (state) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const provider = await memoryProvider(upstream.url);
    const store = new FixtureStore();
    let followCurrent = true;
    let loginChecks = 0;
    let modelGrants = 0;
    const renew = state.endsWith('renews');
    const renewAfterHeaders = state === 'follow renews after headers';
    const rollbackUnknown = state === 'follow rollback unknown';
    const shouldSend =
      state === 'current' || state === 'schedule current' || renew;
    const goal = state.startsWith('goal ');
    const scheduled = state.startsWith('schedule ');
    let scheduleChecks = 0;
    const binding = modelBinding();
    const transaction = {} as Sql;
    const withGoalDispatch = vi.fn<
      NonNullable<ModelGatewayAuthority['withGoalDispatch']>
    >(async (_binding, signal, dispatch) =>
      dispatch(signal, transaction, () => {}),
    );
    const withScheduledDispatch = vi.fn<
      NonNullable<ModelGatewayAuthority['withScheduledDispatch']>
    >(async (_binding, signal, dispatch) =>
      dispatch(signal, () => {
        scheduleChecks++;
        if (
          (state === 'schedule expires' && loginChecks >= 2) ||
          (state === 'schedule changes on socket' && loginChecks >= 3)
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
      }),
    );
    const f = await gatewayFixture({
      provider,
      store,
      binding: {
        ...binding,
        native: {
          ...binding.native,
          ...(goal && {
            goal: { messageId: 'goal-message', receiptId: 'goal-receipt' },
          }),
          ...(scheduled && { scheduledMessageIds: ['schedule-message'] }),
        },
      },
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        openDelivery: () => ({
          signal: new AbortController().signal,
          canDispatch: () => followCurrent,
          ...(renewAfterHeaders && {
            async firstWriteProof() {
              return () => ({ pending: false, changePending: false });
            },
          }),
          async close() {},
        }),
        async assertDeliveryObserved(_binding, signal) {
          signal.throwIfAborted();
          if (
            !followCurrent &&
            (renew || renewAfterHeaders || rollbackUnknown)
          ) {
            followCurrent = true;
          }
        },
        withGoalDispatch,
        withScheduledDispatch,
        async withAccountModelDispatch(
          _binding,
          _signal,
          _route,
          _effort,
          write,
        ) {
          modelGrants++;
          try {
            await write(undefined, () => {
              loginChecks++;
              if (loginChecks === 2 && state === 'login expires')
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              if (
                (loginChecks === 1 && (renew || rollbackUnknown)) ||
                (loginChecks === 2 &&
                  (renewAfterHeaders || state === 'follow expires'))
              )
                followCurrent = false;
            });
          } catch (error) {
            if (rollbackUnknown)
              throw Error('fixture transaction rollback failed');
            throw error;
          }
        },
        async authorizeUsage(context) {
          return {
            personId: context.actor.id,
            organizationId: context.organizationId,
          };
        },
        async confirmOwnerStopped() {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
      },
    });
    cleanup.push(f.close);
    await f.collect();

    expect(loginChecks).toBeGreaterThanOrEqual(rollbackUnknown ? 1 : 2);
    if (renew || renewAfterHeaders || rollbackUnknown)
      expect(modelGrants).toBe(renew ? 2 : 1);
    expect(withGoalDispatch).toHaveBeenCalledTimes(goal ? 2 : 0);
    expect(withScheduledDispatch).toHaveBeenCalledTimes(scheduled ? 1 : 0);
    if (scheduled) expect(scheduleChecks).toBeGreaterThanOrEqual(2);
    if (state === 'schedule changes on socket') {
      expect(loginChecks).toBe(3);
      expect(upstream.requestBodyBytes).toBe(0);
    }
    expect(upstream.requests).toHaveLength(shouldSend ? 1 : 0);
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: shouldSend },
    ]);
  },
);
it.each([
  'backoff',
  'rollback',
  'proof',
  'grant',
  'before-write',
  'socket-write',
  'reconnect',
  'handshake',
  'handshake-cancel',
  'handshake-follow-cancel',
  'acquired',
] as const)(
  'bounds predispatch recovery without canceling an authorized write (%s)',
  async (expires) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const provider = await memoryProvider(upstream.url);
    const store = new FixtureStore();
    const busy = Error('fixture grant busy');
    const budget = new AbortController();
    const caller = new AbortController();
    const expired = Error('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
    const socketClosed = deferred();
    let elapsed = false;
    const recovery = {
      signal: budget.signal,
      assertCurrent() {
        if (elapsed) throw expired;
      },
    };
    let connections = 0;
    upstream.server.on('connection', (socket) => {
      connections++;
      socket.once('close', () => socketClosed.resolve());
    });
    let followCurrent = true;
    let loginChecks = 0;
    let grants = 0;
    let observedRetry = false;
    let ownsProvider = provider;
    const followOnly = expires === 'handshake-follow-cancel';
    const cancelingHandshake = expires === 'handshake-cancel' || followOnly;
    const handshaking = expires === 'handshake' || cancelingHandshake;
    const finalized = deferred();
    if (handshaking) {
      const connect = buildConnector({ allowH2: false });
      let connectCount = 0;
      let retrySocketClosed = false;
      const dispatcher = new Agent({
        connect(options, callback) {
          const number = ++connectCount;
          connect(options, (error, socket) => {
            if (error) {
              callback(error, null);
              return;
            }
            if (number !== 2) {
              callback(null, socket);
              return;
            }
            socket!.once('close', () => {
              retrySocketClosed = true;
            });
            if (!followOnly) budget.abort(expired);
            if (cancelingHandshake)
              caller.abort(Error('fixture caller canceled'));
            setTimeout(() => callback(null, socket), 25);
          });
        },
      });
      cleanup.push(() => dispatcher.destroy());
      ownsProvider = {
        ...provider,
        fetchOwned(fetch, input, init) {
          const owned = { ...init, dispatcher };
          return fetch(input, owned);
        },
      };
      const finishAttempt = store.finishAttempt.bind(store);
      vi.spyOn(store, 'finishAttempt').mockImplementation(async (receipt) => {
        try {
          expect(retrySocketClosed).toBe(true);
          if (cancelingHandshake) expect(receipt.outcome).toBe('canceled');
          await finishAttempt(receipt);
        } finally {
          finalized.resolve();
        }
      });
    }
    const f = await gatewayFixture({
      provider: ownsProvider,
      store,
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        openDelivery: () => ({
          signal: new AbortController().signal,
          canDispatch: () => followCurrent,
          retryBeforeDispatch: (error) => (error === busy ? recovery : false),
          async deliver(_signal, write) {
            await write(() => {});
          },
          async close() {},
        }),
        async assertDeliveryObserved(_binding, signal) {
          if (grants === 1 && expires === 'proof' && !observedRetry) {
            observedRetry = true;
            const stopped = once(signal, 'abort');
            budget.abort(expired);
            await stopped;
          }
          signal.throwIfAborted();
        },
        async withAccountModelDispatch(
          _binding,
          signal,
          _route,
          _effort,
          write,
        ) {
          if (++grants === 1 && !followOnly) {
            if (expires === 'backoff')
              setTimeout(() => budget.abort(expired), 5);
            if (expires === 'rollback') {
              registerModelDispatchRetryBudget(recovery);
              budget.abort(expired);
              await socketClosed.promise;
            }
            throw busy;
          }
          if (expires === 'grant') {
            budget.abort(expired);
            await socketClosed.promise;
            signal.throwIfAborted();
          }
          if (expires === 'before-write') elapsed = true;
          try {
            await write(undefined, () => {
              loginChecks++;
              if (loginChecks === 1 && (expires === 'reconnect' || handshaking))
                followCurrent = false;
              if (loginChecks === 2 && expires === 'socket-write')
                elapsed = true;
            });
          } finally {
            // Expire before re-admission without racing the peer's FIN event
            // against the gateway's local socket close confirmation.
            if (expires === 'reconnect') elapsed = true;
          }
          budget.abort(expired);
          signal.throwIfAborted();
        },
        async authorizeUsage(context) {
          return {
            personId: context.actor.id,
            organizationId: context.organizationId,
          };
        },
        async confirmOwnerStopped() {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
      },
    });
    cleanup.push(f.close);
    const response = await f
      .collect(f.input(caller.signal))
      .catch((error: unknown) => {
        if (!caller.signal.aborted) throw error;
        return [];
      });
    if (handshaking) await finalized.promise;
    const completed = expires === 'acquired';
    if (!caller.signal.aborted)
      expect(response.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: completed ? 'stop' : 'error' },
      });
    expect(grants).toBe(
      completed ||
        expires === 'grant' ||
        (handshaking && !followOnly) ||
        elapsed
        ? 2
        : 1,
    );
    expect(upstream.requests).toHaveLength(completed ? 1 : 0);
    if (expires === 'reconnect') expect(connections).toBe(1);
    if (handshaking) expect(connections).toBeGreaterThanOrEqual(2);
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: completed },
    ]);
  },
);

it('hashes the same trusted context that reaches the provider, and refuses stale context before claiming', async () => {
  const sent = vi.fn();
  const store = new FixtureStore();
  const context = vi.fn(async () => 'sealed memory index');
  const f = await gatewayFixture({
    store,
    readTrustedContext: context,
    provider: {
      classify: () => null,
      async *stream(_binding, input) {
        sent(input);
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  });
  cleanup.push(() => f.close());
  await f.collect({ ...f.input(), system: 'original prompt' });
  expect(sent).toHaveBeenCalledTimes(1);
  const finalInput: unknown = sent.mock.calls[0]![0];
  expect(finalInput).toMatchObject({
    system: 'original prompt\n\nsealed memory index',
  });
  expect([...store.calls.values()][0]?.digest).toBe(
    'sha256:' +
      createHash('sha256').update(JSON.stringify(finalInput)).digest('hex'),
  );
  context.mockRejectedValueOnce(new ModelGatewayError('AUTHORIZATION_DENIED'));
  await f.collect();
  expect(context).toHaveBeenCalledTimes(2);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(store.calls.size).toBe(1);
});

it.each(['owned', 'generic'] as const)(
  'checks for revocation after the %s memory reader and measures every seal phase',
  async (mode) => {
    const binding = modelBinding();
    const delivery = new AbortController();
    const store = new FixtureStore();
    let authorized = true;
    const read = vi.fn(async () => {
      authorized = false;
      return 'synthetic index';
    });
    const prepareSeal = vi.fn(
      async (
        actual: ModelCallBinding,
        signal: AbortSignal,
        owner: AbortSignal,
      ) => {
        expect(actual).toEqual(binding);
        expect(owner).toBe(delivery.signal);
        signal.throwIfAborted();
        return read;
      },
    );
    const legacy = vi.fn(async () => read());
    const assertCall = vi.fn(
      async (_call: ModelCallBinding, signal: AbortSignal) => {
        signal.throwIfAborted();
        if (!authorized) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      },
    );
    const f = await gatewayFixture({
      nextBinding: () => binding,
      store,
      readTrustedContext: Object.assign(legacy, { prepareSeal }),
      authority: {
        assertCall,
        ...(mode === 'owned' && {
          openDelivery: () => ({ signal: delivery.signal, async close() {} }),
        }),
        async authorizeUsage() {
          throw Error('Unexpected usage query');
        },
        async confirmOwnerStopped() {
          throw Error('Unexpected reconciliation');
        },
      },
      provider: {
        classify: () => null,
        stream() {
          throw Error('Unexpected provider dispatch');
        },
      },
    });
    cleanup.push(f.close);
    const diagnostics = channel('allrice:model-gateway:timing');
    const timings: unknown[] = [];
    const record = (message: unknown) => timings.push(message);
    diagnostics.subscribe(record);
    try {
      await f.collect();
    } finally {
      diagnostics.unsubscribe(record);
    }
    expect(read).toHaveBeenCalledOnce();
    expect(prepareSeal).toHaveBeenCalledTimes(mode === 'owned' ? 1 : 0);
    expect(legacy).toHaveBeenCalledTimes(mode === 'generic' ? 1 : 0);
    expect(assertCall).toHaveBeenCalledTimes(mode === 'owned' ? 2 : 3);
    expect(timings).toEqual(
      ['pre', 'reader', 'post'].map((phase) => ({
        nativeCallId: binding.native.callId,
        stage: 'seal-' + phase,
        durationMs: expect.any(Number),
        ok: phase !== 'post',
      })),
    );
    expect(store.calls.size).toBe(0);
    expect(store.rows.size).toBe(0);
  },
);

it.each([
  ['authorization_denied', 403, 'AUTHORIZATION_DENIED'],
  ['55P03', 503, 'PROVIDER_FAILED'],
] as const)(
  'reports seal authority failure %s without opening an upstream attempt',
  async (code, status, fault) => {
    const failure = Object.assign(Error('private fixture text'), { code });
    const assertCall = vi.fn(async () => {});
    assertCall.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    const stream = vi.fn(() => {
      throw Error('Unexpected provider dispatch');
    });
    const reader = vi.fn(async () => 'unreachable memory index');
    const f = await gatewayFixture({
      readTrustedContext: reader,
      authority: {
        assertCall,
        async authorizeUsage() {
          throw Error('Unexpected usage query');
        },
        async confirmOwnerStopped() {
          throw Error('Unexpected reconciliation');
        },
      },
      provider: { classify: () => null, stream },
    });
    cleanup.push(f.close);
    const response = await fetch(f.url + '/v1/stream', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
      },
      body: JSON.stringify({ messages: f.input().messages }),
    });
    expect(response.status).toBe(status);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: fault } },
    });
    expect(body).not.toContain(failure.message);
    expect(reader).not.toHaveBeenCalled();
    expect(f.store.calls.size).toBe(0);
    expect(f.store.rows.size).toBe(0);
    expect(stream).not.toHaveBeenCalled();
  },
);

it.each([
  ['capacity', 'sealed memory index'],
  ['route', 'sealed memory index'],
  ['route', ''],
])(
  'checks a sealed context after %s changes authority, even with an empty index (%j)',
  async (gate, index) => {
    const upstream = await upstreamFixture();
    cleanup.push(() => upstream.close());
    const provider = await memoryProvider(upstream.url);
    const store = new FixtureStore();
    const routeEntered = deferred();
    const routeReleased = deferred();
    let archived = false;
    store.beforeStart = async () => {
      if (gate === 'capacity') archived = true;
    };
    const phases: string[] = [];
    const f = await gatewayFixture({
      provider: {
        ...provider,
        async assertDispatchCurrent() {
          if (gate === 'route') {
            routeEntered.resolve();
            await routeReleased.promise;
          }
        },
      },
      store,
      async readTrustedContext(_binding, _signal, phase) {
        phases.push(phase);
        return index;
      },
      async withTrustedContext(_binding, _signal, _route, dispatch) {
        phases.push('dispatch');
        if (archived) throw new ModelGatewayError('AUTHORIZATION_DENIED');
        await dispatch(index);
      },
    });
    cleanup.push(() => f.close());
    const result = f.collect();
    if (gate === 'route') {
      try {
        await routeEntered.promise;
        archived = true;
      } finally {
        routeReleased.resolve();
      }
    }
    await result;
    expect(phases).toEqual(['seal', 'dispatch']);
    expect(store.calls.size).toBe(1);
    expect(upstream.requests).toHaveLength(0);
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'failed', httpStatus: null },
    ]);
  },
);
it.each(['current', 'revoked', 'changed before write'] as const)(
  'replays BrandMedia frames only with their sealed memory context (%s)',
  async (state) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const provider = await memoryProvider(upstream.url);
    const originalIndex = 'personal summary from the previous step';
    const index =
      state === 'revoked' ? 'current personal summary' : originalIndex;
    const digest = (document: string) =>
      'sha256:' + createHash('sha256').update(document).digest('hex');
    const callId = ToolCallId('brand-memory-lookup');
    const source = { provider: 'openai', model: 'fixture-model' };
    const reply = (body: string, lookup = false) =>
      createAssistantMessage({
        source,
        content: [
          { type: 'text', text: body },
          ...(lookup
            ? [
                {
                  type: 'tool-call' as const,
                  id: callId,
                  name: 'lookup',
                  arguments: '{}',
                },
              ]
            : []),
        ],
      });
    const older = reply('previous BrandMedia reply', true);
    const safe = reply('BrandMedia reply formed without personal memory', true);
    const result = (value: string) =>
      createToolResultMessage({
        callId,
        content: [{ type: 'text', text: value }],
        isError: false,
      });
    const f = await gatewayFixture({
      provider,
      authority: {
        async assertCall(_call, active) {
          active.throwIfAborted();
        },
        async authorizeUsage(context) {
          return {
            personId: context.actor.id,
            organizationId: context.organizationId,
          };
        },
        async confirmOwnerStopped() {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        },
        recordsBrandMediaMemory: () => true,
      },
      readTrustedContext: async () => index,
      withTrustedContext: async (_call, _active, _authority, dispatch) =>
        dispatch(state === 'changed before write' ? '' : index),
    });
    cleanup.push(f.close);
    const { messages, tools } = f.input();
    const response = await fetch(f.url + '/v1/stream', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
      },
      body: JSON.stringify({
        messages: [
          ...messages,
          { ...older, [MODEL_BRAND_MEDIA_MEMORY_FIELD]: digest(originalIndex) },
          result('previous paired tool result'),
          {
            role: 'user',
            source: {
              kind: 'repeat-tool-reminder',
              form: 'notice',
              summary: 'lookup × 5',
            },
            content: [{ type: 'text', text: 'previous repeated arguments' }],
          },
          { ...safe, [MODEL_BRAND_MEDIA_MEMORY_FIELD]: digest('') },
          result('independent paired tool result'),
          ...messages,
        ],
        tools,
      }),
    });
    await response.text();
    const body = JSON.stringify(upstream.requests[0]?.body);
    if (state === 'changed before write') {
      expect(upstream.requests).toHaveLength(0);
      return;
    }
    expect(response.headers.get(MODEL_BRAND_MEDIA_MEMORY_HEADER)).toBe(
      digest(index),
    );
    expect(upstream.requests).toHaveLength(1);
    expect(body).toContain(index);
    expect(body).not.toContain(MODEL_BRAND_MEDIA_MEMORY_FIELD);
    expect(body).toContain('BrandMedia reply formed without personal memory');
    expect(body).toContain('independent paired tool result');
    if (state === 'current') {
      expect(body).toContain('previous BrandMedia reply');
      expect(body).toContain('previous paired tool result');
      expect(body).toContain('previous repeated arguments');
    } else {
      expect(body).not.toContain('previous BrandMedia reply');
      expect(body).not.toContain('previous paired tool result');
      expect(body).not.toContain('previous repeated arguments');
    }
  },
);
it.each([false, true])(
  'withholds the file excerpt until the owned dispatcher checks current authority (revoked %s)',
  async (revoked) => {
    const upstream = await upstreamFixture();
    cleanup.push(() => upstream.close());
    const provider = await memoryProvider(upstream.url);
    const store = new FixtureStore();
    const secret = 'isolated-file-excerpt-' + randomUUID();
    let allowed = true;
    store.beforeStart = async () => {
      allowed = !revoked;
    };
    let sealed = false;
    const f = await gatewayFixture({
      provider,
      store,
      async prepareReferences(_binding, messages) {
        sealed = true;
        return {
          messages: messages.map((message) => ({
            ...message,
            content: [
              ...message.content,
              { type: 'text' as const, text: secret },
            ],
          })),
          async withCurrent(_active, _authority, dispatch) {
            expect(sealed).toBe(true);
            if (!allowed) throw new ModelGatewayError('AUTHORIZATION_DENIED');
            await dispatch();
          },
        };
      },
    });
    cleanup.push(() => f.close());
    await f.collect();
    expect(upstream.requests).toHaveLength(revoked ? 0 : 1);
    if (!revoked)
      expect(JSON.stringify(upstream.requests[0]?.body)).toContain(secret);
  },
);
it('does not send the sealed index if the selected route is revoked while waiting on recovery', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(() => upstream.close());
  const provider = await memoryProvider(upstream.url);
  const entered = deferred();
  const released = deferred();
  const index = 'confirmed memory only';
  let ready = true;
  const store = new FixtureStore();
  const f = await gatewayFixture({
    store,
    provider: {
      ...provider,
      async assertDispatchCurrent() {
        expect(ready).toBe(true);
        return {
          assertCurrent() {
            if (!ready) throw new ModelGatewayError('AUTHORIZATION_DENIED');
          },
        };
      },
    },
    async readTrustedContext() {
      return index;
    },
    async withTrustedContext(_binding, _signal, _route, dispatch) {
      entered.resolve();
      await released.promise;
      await dispatch(index);
    },
  });
  cleanup.push(() => f.close());
  const result = f.collect();
  try {
    await entered.promise;
    ready = false;
  } finally {
    released.resolve();
  }
  await result;
  expect(upstream.requests).toHaveLength(0);
  expect([...store.rows.values()]).toMatchObject([
    { dispatchObserved: false, outcome: 'failed', httpStatus: null },
  ]);
  expect(store.slots.get(f.binding.vm.personId)?.size).toBe(0);
});
it.each(['memory', 'browser login', 'legacy observer'] as const)(
  'defers %s authorization until a queued real connection can write HTTP',
  async (gate) => {
    const upstream = await upstreamFixture();
    cleanup.push(() => upstream.close());
    let wireBytes = 0;
    upstream.server.on('connection', (socket) => {
      socket.on('data', (chunk) => {
        wireBytes += chunk.byteLength;
      });
    });
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(() => native.close());
    const connected = deferred();
    const admitted = deferred();
    const connect = buildConnector({ allowH2: false });
    const dispatcher = new Agent({
      allowH2: false,
      connect(options, done) {
        connect(options, (error, socket) => {
          if (error) {
            done(error, null);
            return;
          }
          connected.resolve();
          void admitted.promise.then(() => done(null, socket!));
        });
      },
    });
    cleanup.push(() => dispatcher.destroy());
    let revoked = false;
    const store = new FixtureStore();
    const assertRevoked = vi.fn(async () => {
      expect(revoked).toBe(true);
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    });
    const observed = vi.fn(async () => {});
    const accountGrant = vi.fn<
      NonNullable<ModelGatewayAuthority['withAccountModelDispatch']>
    >(async (_binding, _signal, _route, _effort, write) => write());
    const f = await gatewayFixture({
      store,
      provider: {
        ...native.provider,
        fetchOwned(fetch, request, init) {
          const owned = { ...init, dispatcher };
          return fetch(request, owned);
        },
      },
      ...(gate === 'memory'
        ? {
            readTrustedContext: async () => 'confirmed memory only',
            withTrustedContext: assertRevoked,
          }
        : {
            authority: {
              openDelivery: () => ({
                signal: new AbortController().signal,
                ...(gate === 'legacy observer' && { canDispatch: () => true }),
                async close() {},
              }),
              ...(gate !== 'legacy observer' && {
                assertDeliveryObserved: observed,
              }),
              async assertCall(_binding, signal) {
                signal.throwIfAborted();
                if (gate === 'legacy observer' && revoked)
                  await assertRevoked();
              },
              withAccountModelDispatch:
                gate === 'legacy observer' ? accountGrant : assertRevoked,
              async authorizeUsage() {
                throw Error('unexpected usage request');
              },
              async confirmOwnerStopped() {
                throw Error('unexpected reconciliation request');
              },
            },
          }),
    });
    cleanup.push(() => f.close());
    const result = f.collect();
    try {
      await Promise.race([
        connected.promise,
        result.then(() => {
          throw Error('Attempt finished before wire readiness');
        }),
      ]);
      expect(assertRevoked).not.toHaveBeenCalled();
      if (gate === 'browser login') expect(observed).toHaveBeenCalledOnce();
      expect(wireBytes).toBe(0);
      revoked = true;
    } finally {
      admitted.resolve();
    }
    await result;
    if (gate === 'legacy observer') expect(assertRevoked).toHaveBeenCalled();
    else expect(assertRevoked).toHaveBeenCalledOnce();
    expect(accountGrant).not.toHaveBeenCalled();
    expect(upstream.requests).toHaveLength(0);
    expect(wireBytes).toBe(0);
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'failed', httpStatus: null },
    ]);
  },
);

it('retires a capacity waiter on account revocation without needing a slot to open', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const store = new FixtureStore();
  const start = vi.spyOn(store, 'tryStartAttempt').mockResolvedValue(false);
  const observing = deferred();
  const delivery = new AbortController();
  const close = vi.fn(async () => {});
  const f = await gatewayFixture({
    provider: native.provider,
    store,
    authority: {
      async assertCall(_binding, signal) {
        signal.throwIfAborted();
      },
      openDelivery: () => ({ signal: delivery.signal, close }),
      async assertDeliveryObserved() {
        observing.resolve();
      },
      async authorizeUsage() {
        throw Error('unexpected usage request');
      },
      async confirmOwnerStopped() {
        throw Error('unexpected reconciliation request');
      },
    },
  });
  cleanup.push(f.close);
  const stream = f.collect();
  try {
    await Promise.race([
      observing.promise,
      stream.then(() => {
        throw Error('Capacity waiter ended before observing revocation');
      }),
    ]);
    expect(start).toHaveBeenCalledOnce();
  } finally {
    delivery.abort(new ModelGatewayError('AUTHORIZATION_DENIED'));
    await stream;
  }
  expect(upstream.requests).toHaveLength(0);
  expect(store.rows.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it('releases the memory guard after a confirmed body write while upstream response is held', async () => {
  const upstream = await upstreamFixture({ hold: true });
  cleanup.push(() => upstream.close());
  const provider = await memoryProvider(upstream.url);
  const authorized = deferred();
  const index = 'confirmed memory only';
  const f = await gatewayFixture({
    provider,
    readTrustedContext: async () => index,
    async withTrustedContext(_binding, _signal, _route, dispatch) {
      await dispatch(index);
      authorized.resolve();
    },
  });
  cleanup.push(() => f.close());
  const result = f.collect();
  await Promise.race([
    Promise.all([authorized.promise, upstream.whenCount(1)]),
    result.then(() => {
      throw Error('Attempt finished before guarded wire write');
    }),
  ]);
  try {
    expect(JSON.stringify(upstream.requests[0]?.body)).toContain(index);
    expect(upstream.active).toBe(1);
  } finally {
    upstream.complete(0);
  }
  await result;
  expect([...f.store.rows.values()]).toMatchObject([
    { dispatchObserved: true, outcome: 'closed', httpStatus: 200 },
  ]);
});
it('rejects a chunked oversized request without waiting for EOF or dispatching upstream', async () => {
  const f = await setup();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const outgoing = request(
      f.url + '/v1/stream',
      {
        method: 'POST',
        headers: {
          'x-allrice-model-contract': '1',
          'transfer-encoding': 'chunked',
        },
      },
      (response) => {
        response.once('error', reject);
        response.resume();
        response.once('end', () => {
          resolve(response.statusCode);
          outgoing.destroy();
        });
      },
    );
    outgoing.once('error', reject);
    // Keep the upload open and send only one byte past the cap. Queuing a
    // whole extra MiB races the required early response against client EPIPE.
    const chunk = Buffer.alloc(1024 * 1024, 32);
    let remaining = 8;
    const write = () => {
      if (remaining === 0) {
        outgoing.write(' ');
        return;
      }
      remaining -= 1;
      outgoing.write(chunk, (error) => {
        if (error) reject(error);
        else write();
      });
    };
    write();
  });
  expect(status).toBe(413);
  expect(f.upstream.requests).toHaveLength(0);
  expect(f.store.rows.size).toBe(0);
});
it('frozen gateway grants no reference and durable issuance waits for real activation', async () => {
  const f = await setup();
  const admission = new FixtureAdmission();
  const g = await gatewayFixture({ provider: f.native.provider, admission });
  cleanup.push(() => g.close());
  const fence = { binding: g.binding.vm, freezeId: 'synthetic', version: '1' };
  await admission.participant.freeze(fence, new AbortController().signal);
  const caller = new AbortController();
  const issue = vi.fn(async () => 'synthetic-reference');
  const reference = g.gateway.issueReference!(g.binding, caller.signal, issue);
  void reference.catch(() => {});
  await admission.deferred.promise;
  expect(issue).not.toHaveBeenCalled();
  caller.abort();
  await expect(reference).rejects.toBeDefined();
  expect(issue).not.toHaveBeenCalled();
  expect(admission.records.size).toBe(0);
});

const finish = (chunks: StreamChunk[]) =>
  chunks.findLast((chunk) => chunk.type === 'finish');

it.each(['completed', 'truncated', 'canceled', 'failed-cr'] as const)(
  'runs buffered Responses deltas through the real PiAi gateway path (%s)',
  async (mode) => {
    const sse = (type: string, data: object) =>
      'data: ' + JSON.stringify({ type, ...data }) + '\r\n\r\n';
    const streamed = [{ q: '中文🙂\\\r\n'.repeat(700) }, { q: '上海🙂' }];
    const canonical = [streamed[0]!, { q: '上海市' }];
    const item = (index: number, args: string) => ({
      type: 'function_call',
      id: 'fc_' + index,
      call_id: 'call_' + index,
      name: 'lookup',
      arguments: args,
    });
    const pieces = streamed.map(({ q }, output_index) =>
      JSON.stringify({ q })
        .match(/[\s\S]{1,8}/g)!
        .map((delta, index) =>
          sse('response.function_call_arguments.delta', {
            output_index,
            item_id: 'fc_' + output_index,
            delta,
            obfuscation: 'fixture-padding-' + index,
          }),
        ),
    );
    const buffer =
      canonical
        .map((_, index) =>
          sse('response.output_item.added', {
            output_index: index,
            item: item(index, ''),
          }),
        )
        .join('') +
      [...pieces[0]!.slice(0, 5), ...pieces[1]!, ...pieces[0]!.slice(5)].join(
        '',
      );
    const requests: { input: object[] }[] = [];
    const closed = deferred();
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.once('close', closed.resolve);
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(buffer);
        if (mode === 'canceled') return;
        if (mode === 'failed-cr') {
          res.write(
            sse('response.failed', {
              response: {
                status: 'failed',
                error: { code: 'fixture_error', message: 'fixture failure' },
              },
            }).replaceAll('\r\n', '\r'),
          );
          // Keep the socket open so only delivery of the error can end the stream.
          return;
        }
        if (mode === 'truncated') {
          res.end('data: {"type":"response.completed"');
          return;
        }
        for (const [index, args] of canonical.entries()) {
          const value = JSON.stringify(args);
          res.write(
            sse('response.function_call_arguments.done', {
              output_index: index,
              item_id: 'fc_' + index,
              arguments: value,
            }),
          );
          res.write(
            sse('response.output_item.done', {
              output_index: index,
              item: item(index, value),
            }),
          );
        }
        res.end(
          sse('response.completed', {
            response: {
              id: 'resp_fixture',
              status: 'completed',
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                total_tokens: 15,
                input_tokens_details: { cached_tokens: 4 },
              },
            },
          }),
        );
      });
    });
    cleanup.push(() => closeServer(upstream));
    const native = await nativeProviderFixture(await listen(upstream), {
      api: 'openai-responses',
    });
    cleanup.push(native.close);
    const f = await gatewayFixture({ provider: native.provider });
    cleanup.push(f.close);
    const stop = new AbortController();
    const deadline =
      mode === 'failed-cr' ? AbortSignal.timeout(3_000) : undefined;
    const signal = deadline
      ? AbortSignal.any([stop.signal, deadline])
      : stop.signal;
    const output: StreamChunk[] = [];
    const consume = async () => {
      for await (const chunk of f.adapter.stream(f.input(signal))) {
        output.push(chunk);
        if (mode === 'canceled' && chunk.type === 'tool-call-delta')
          stop.abort();
      }
    };
    if (mode === 'canceled') {
      await consume().catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
      });
      expect(stop.signal.aborted).toBe(true);
      await closed.promise;
      await f.gateway.revoke(f.binding.vm);
      expect(finish(output)?.reason.kind).not.toBe('tool-calls');
    } else {
      await consume();
      if (deadline) {
        expect(deadline.aborted).toBe(false);
        await closed.promise;
      }
      const deltas = output.filter((chunk) => chunk.type === 'tool-call-delta');
      expect(deltas.length).toBeLessThan(pieces[0]!.length / 2);
      expect(
        streamed.map((_, index) =>
          deltas
            .filter((chunk) => chunk.index === index)
            .map((chunk) => chunk.argumentsDelta)
            .join(''),
        ),
      ).toEqual(streamed.map((value) => JSON.stringify(value)));
      expect(finish(output)?.reason.kind).toBe(
        mode === 'completed' ? 'tool-calls' : 'error',
      );
    }
    expect(requests).toHaveLength(1);
    expect(f.admission.records.size).toBe(0);
    expect([...f.store.rows.values()]).toMatchObject([
      {
        dispatchObserved: true,
        httpStatus: 200,
        terminal:
          mode === 'completed'
            ? 'completed'
            : mode === 'failed-cr'
              ? 'failed'
              : null,
        outcome: mode === 'canceled' ? 'canceled' : 'closed',
        usage:
          mode === 'completed'
            ? {
                inputTokens: 12,
                outputTokens: 3,
                totalTokens: 15,
                cachedInputTokens: 4,
                usageComplete: true,
              }
            : { totalTokens: null, usageComplete: false },
      },
    ]);
    const tools = output.flatMap((chunk) =>
      chunk.type === 'block-end' && chunk.block.type === 'tool-call'
        ? [chunk.block]
        : [],
    );
    if (mode !== 'completed') {
      expect(tools).toEqual([]);
      return;
    }
    expect(tools.map((tool) => JSON.parse(tool.arguments))).toEqual(canonical);
    await f.collect({
      ...f.input(),
      messages: [
        ...f.input().messages,
        createAssistantMessage({
          content: tools,
          source: { provider: 'host-gateway', model: 'fixture-model' },
        }),
        ...tools.map((tool) =>
          createToolResultMessage({
            callId: tool.id,
            content: [{ type: 'text', text: '结果' }],
            isError: false,
          }),
        ),
      ],
    });
    expect(requests[1]!.input).toEqual(
      expect.arrayContaining(
        canonical.map((args, index) =>
          expect.objectContaining({
            type: 'function_call',
            call_id: `call_${index}_fc_${index}`,
            arguments: JSON.stringify(args),
          }),
        ),
      ),
    );
    expect(requests[1]!.input).toEqual(
      expect.arrayContaining(
        tools.map((_, index) =>
          expect.objectContaining({
            type: 'function_call_output',
            call_id: `call_${index}_fc_${index}`,
          }),
        ),
      ),
    );
  },
);

describe.sequential(
  'host model gateway: actual HTTP + native public DSH provider',
  () => {
    it('用户“请查一下大米价格”获得原生文本/工具增量，工具结果经同入口往返，逐实际请求落账', async () => {
      const f = await setup({ tools: true });
      const chunks = await f.collect();
      expect(
        chunks
          .filter((c) => c.type === 'text-delta')
          .map((c) => c.text)
          .join(''),
      ).toBe('Hello world');
      const calls = chunks.filter((c) => c.type === 'tool-call-delta');
      expect(calls.map((c) => c.argumentsDelta).join('')).toBe('{"q":"rice"}');
      expect(finish(chunks)).toMatchObject({ reason: { kind: 'tool-calls' } });
      const toolId = calls[0]!.id;
      const next: GenerateOptions = {
        ...f.input(),
        messages: [
          ...f.input().messages,
          createAssistantMessage({
            content: [
              {
                type: 'tool-call',
                id: toolId,
                name: 'lookup',
                arguments: '{"q":"rice"}',
              },
            ],
            source: { provider: 'host-gateway', model: 'fixture-model' },
          }),
          createToolResultMessage({
            callId: toolId,
            content: [{ type: 'text', text: '合成价格 6 元' }],
            isError: false,
          }),
        ],
      };
      await f.collect(next);
      expect(f.upstream.requests[1]!.body.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'tool', content: '合成价格 6 元' }),
        ]),
      );
      expect(
        await f.gateway.ledger.summarize(
          f.binding.context,
          new AbortController().signal,
        ),
      ).toMatchObject({
        inputTokens: 24,
        outputTokens: 6,
        totalTokens: 30,
        cachedInputTokens: 8,
        attemptCount: 2,
        receiptCount: 2,
        usageComplete: true,
      });
      expect([...f.store.rows.values()]).toHaveLength(2);
      expect(f.errors).toEqual([]);
    });

    it.each([401, 429, 503])(
      '上游%s失败照实记独立attempt，缺usage保持null',
      async (status) => {
        const f = await setup({ status });
        const chunks = await f.collect();
        expect(finish(chunks)).toMatchObject({ reason: { kind: 'error' } });
        const rows = [...f.store.rows.values()];
        expect(rows.length).toBeGreaterThan(0);
        expect(rows).toHaveLength(f.upstream.requests.length);
        expect(
          rows.every(
            (r) =>
              r.httpStatus === status &&
              r.usage.totalTokens === null &&
              !r.usage.usageComplete,
          ),
        ).toBe(true);
        expect(
          (
            await f.store.usage(
              f.binding.vm.personId,
              f.binding.vm.organizationId,
            )
          ).totalTokens,
        ).toBeNull();
        // A business refusal with confirmed real HTTP shutdown is finished,
        // rather than being mislabeled as unknown admission activity.
        expect(f.admission.records.size).toBe(0);
        expect(f.admission.finished).toHaveLength(1);
      },
    );

    it('原生SDK maxRetries=0的421不在单个fetch内隐藏重发，下次显式调用独立记200', async () => {
      const f = await setup({ firstRequestStatus: 421 });
      const chunks = await f.collect();
      const observed = {
        requests: f.upstream.requests.length,
        statuses: [...f.store.rows.values()].map((r) => r.httpStatus),
      };
      expect(observed, JSON.stringify(observed)).toEqual({
        requests: 1,
        statuses: [421],
      });
      expect(finish(chunks)).toMatchObject({ reason: { kind: 'error' } });
      expect([...f.store.rows.values()][0]).toMatchObject({
        dispatchObserved: true,
        usage: { totalTokens: null, usageComplete: false },
      });
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
      expect(finish(await f.collect())).toMatchObject({
        reason: { kind: 'stop' },
      });
      expect(f.upstream.requests).toHaveLength(2);
      expect(f.upstream.requests[1]!.body).toEqual(
        f.upstream.requests[0]!.body,
      );
      expect([...f.store.rows.values()].map((r) => r.httpStatus)).toEqual([
        421, 200,
      ]);
      expect(
        (
          await f.store.usage(
            f.binding.vm.personId,
            f.binding.vm.organizationId,
          )
        ).totalTokens,
      ).toBeNull();
    });

    it('无body的auth-refresh也不隐藏重放421，仍属于原call且usage未知', async () => {
      const upstream = await upstreamFixture({ firstRequestStatus: 421 });
      cleanup.push(() => upstream.close());
      const provider: GatewayProvider = {
        classify() {
          return { kind: 'auth-refresh', protocol: 'opaque' };
        },
        async *stream() {
          const status = await withGatewayAuthTransaction(async () => {
            const response = await fetch(upstream.url + '/refresh', {
              method: 'POST',
              signal: AbortSignal.timeout(15_000),
            });
            await response.text();
            return response.status;
          });
          yield nativeFailure('HTTP_' + status);
        },
      };
      const f = await gatewayFixture({ provider });
      cleanup.push(() => f.close());
      expect(finish(await f.collect())).toMatchObject({
        reason: { kind: 'error', failure: { code: 'HTTP_421' } },
      });
      expect(upstream.requests).toHaveLength(1);
      expect([...f.store.rows.values()]).toMatchObject([
        {
          callId: [...f.store.calls.keys()][0],
          kind: 'auth-refresh',
          httpStatus: 421,
          usage: { totalTokens: null },
        },
      ]);
      expect(f.store.slots.get(f.binding.vm.personId)?.size ?? 0).toBe(0);
    });

    it.each(['GET', 'HEAD'])(
      '%s无法禁用隐藏421重放，在实际上游外发前拒绝',
      async (method) => {
        const upstream = await upstreamFixture();
        cleanup.push(() => upstream.close());
        const f = await gatewayFixture({
          provider: {
            classify() {
              return { kind: 'model', protocol: 'opaque' };
            },
            async *stream(_binding, _input, signal) {
              await fetch(upstream.url + '/v1', { method, signal });
              yield nativeFailure('UNREACHABLE');
            },
          },
        });
        cleanup.push(() => f.close());
        expect(finish(await f.collect())).toMatchObject({
          reason: { kind: 'error', failure: { code: 'UNSUPPORTED_UPSTREAM' } },
        });
        expect(upstream.requests).toHaveLength(0);
        expect(f.store.rows.size).toBe(0);
      },
    );

    it('EOF缺明确终止不能伪造成功；有usage也不等同完整完成', async () => {
      const f = await setup({ missingTerminal: true });
      const chunks = await f.collect();
      // The native adapter may diagnose STREAM_CLOSED before the gateway guard;
      // both preserve the real failure rather than manufacturing completion.
      expect(finish(chunks)).toMatchObject({ reason: { kind: 'error' } });
      expect([...f.store.rows.values()][0]).toMatchObject({
        terminal: null,
        usage: { inputTokens: 12 },
      });
      expect(
        (
          await f.store.usage(
            f.binding.vm.personId,
            f.binding.vm.organizationId,
          )
        ).usageComplete,
      ).toBe(false);
    });

    it('上游未返回usage时忽略原生适配器合成0，账本和响应均不伪报0', async () => {
      const f = await setup({ missingUsage: true });
      const chunks = await f.collect();
      expect(finish(chunks)).toMatchObject({ reason: { kind: 'stop' } });
      expect(chunks.some((c) => c.type === 'usage')).toBe(false);
      expect([...f.store.rows.values()][0]!.usage).toMatchObject({
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        usageComplete: false,
      });
    });

    it('主动取消/浏览器断开传到实际上游，取消真实收尾后释放租约', async () => {
      const f = await setup({ hold: true });
      const controller = new AbortController();
      const collecting = f
        .collect(f.input(controller.signal))
        .catch((error) => error);
      await f.upstream.whenCount(1);
      controller.abort(new Error('synthetic browser refreshed'));
      await collecting;
      await f.upstream.closed;
      await f.gateway.revoke(f.binding.vm);
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
      expect([...f.store.rows.values()][0]).toMatchObject({
        outcome: 'canceled',
        usage: { totalTokens: null },
      });
    });

    it('已dispatch但headers前真实socket关闭：保留失败事实，独立close确认后正常finish', async () => {
      const f = await setup({ disconnectBeforeHeaders: true });
      expect(finish(await f.collect())).toMatchObject({
        reason: { kind: 'error' },
      });
      expect(f.upstream.requests).toHaveLength(1);
      expect([...f.store.rows.values()]).toMatchObject([
        {
          dispatchObserved: true,
          httpStatus: null,
          outcome: 'failed',
          usage: { totalTokens: null, usageComplete: false },
        },
      ]);
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
      expect(f.admission.records.size).toBe(0);
      expect(f.admission.finished).toHaveLength(1);
    });

    it('第九路排队，另一人仍可执行；结束第1路才让第9路实际派发', async () => {
      const upstream = await upstreamFixture({ hold: true });
      cleanup.push(upstream.close);
      const provider = await memoryProvider(upstream.url);
      const f = await gatewayFixture({ provider });
      cleanup.push(f.close);
      const requests = Array.from({ length: 9 }, () => f.collect());
      await f.store.queued.promise;
      await upstream.whenCount(8);
      expect(upstream.requests).toHaveLength(8);
      const signal = new AbortController().signal;
      const lease = {
        binding: f.binding.vm,
        freezeId: 'freeze-with-queued',
        version: 'exact-1',
      };
      expect(f.gateway.admission).toBe(f.admission.participant);
      const frozen = await f.gateway.admission.freeze(lease, signal);
      expect(frozen).toMatchObject({ active: 8, queued: 1, deferred: 0 });
      await f.gateway.admission.thaw(lease, signal);
      f.admission.entryReleased = true;
      f.admission.release();
      const other = await gatewayFixture({
        provider,
        store: f.store,
        binding: modelBinding(),
      });
      cleanup.push(() => other.close());
      const otherRequest = other.collect();
      await upstream.whenCount(9);
      expect(f.store.slots.get(other.binding.vm.personId)?.size).toBe(1);
      upstream.complete(0);
      await upstream.whenCount(10);
      for (let index = 1; index < 10; index++) upstream.complete(index);
      await Promise.all([...requests, otherRequest]);
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
      expect(f.store.slots.get(other.binding.vm.personId)?.size).toBe(0);
      expect(
        [...f.store.rows.values()].filter(
          (r) => r.personId === other.binding.vm.personId,
        ),
      ).toHaveLength(1);
      expect(
        [...f.store.rows.values()].filter(
          (r) => r.personId === f.binding.vm.personId,
        ),
      ).toHaveLength(9);
    });

    it.each(['ready', 'client-cancel'] as const)(
      '冻结后的真实请求%s：门外等待、双release之前无provider/claim/HTTP且不重放旧执行',
      async (outcome) => {
        const f = await setup();
        let providerStarts = 0;
        const deliverTerminal = vi.fn();
        const second = await gatewayFixture({
          provider: {
            ...f.native.provider,
            stream(...args) {
              providerStarts++;
              return f.native.provider.stream(...args);
            },
          },
          store: f.store,
          binding: f.binding,
          admission: f.admission,
          authority: {
            async assertCall(_binding, signal) {
              signal.throwIfAborted();
            },
            openDelivery: () => ({
              signal: new AbortController().signal,
              deliverTerminal,
              async close() {},
            }),
            async authorizeUsage() {
              throw Error('unexpected usage request');
            },
            async confirmOwnerStopped() {
              throw Error('unexpected reconciliation request');
            },
          },
        });
        cleanup.push(() => second.close());
        const signal = new AbortController().signal;
        const lease = {
          binding: f.binding.vm,
          freezeId: 'exact-old-freeze',
          version: 'exact-old-version',
        };
        await f.gateway.admission.freeze(lease, signal);
        const caller = new AbortController();
        const result = fetch(second.url + '/v1/stream', {
          method: 'POST',
          signal: caller.signal,
          headers: { 'x-allrice-model-contract': '1' },
          body: JSON.stringify({ messages: second.input().messages }),
        })
          .then(async (response) => ({
            status: response.status,
            body: await response.text(),
          }))
          .catch((error: unknown) => ({ error }));
        await f.admission.waiting.promise;
        expect(f.admission.observe(f.binding.vm)).toMatchObject({
          active: 0,
          queued: 0,
          deferred: 1,
        });
        expect(f.store.calls.size).toBe(0);
        expect(f.store.rows.size).toBe(0);
        expect(providerStarts).toBe(0);
        await f.gateway.admission.thaw(lease, signal);
        expect(f.admission.wakeCount).toBe(0);
        if (outcome === 'client-cancel') {
          caller.abort(new Error('caller no longer wants this request'));
          await result;
          await second.gateway.revoke(f.binding.vm);
        }
        f.admission.entryReleased = true;
        f.admission.release();
        const response = await result;
        if (outcome === 'ready') {
          expect(response).toMatchObject({ status: 200 });
          if ('body' in response)
            expect(JSON.parse(response.body)).toMatchObject({
              type: 'finish',
              reason: {
                kind: 'aborted',
                failure: { code: 'EXECUTION_REBIND_REQUIRED' },
              },
            });
        }
        expect(f.admission.wakeCount).toBe(outcome === 'ready' ? 1 : 0);
        expect(providerStarts).toBe(0);
        expect(deliverTerminal).not.toHaveBeenCalled();
        expect(f.upstream.requests).toHaveLength(0);
        expect(f.admission.records.size).toBe(0);
      },
    );

    it('不同gateway/企业中的同person仍共用8路；撤销取消活动和排队请求', async () => {
      const f = await setup({ hold: true });
      const otherBinding = modelBinding(f.binding.vm.personId, randomUUID());
      const second = await gatewayFixture({
        provider: f.native.provider,
        store: f.store,
        binding: otherBinding,
      });
      cleanup.push(() => second.close());
      const active = Array.from({ length: 8 }, () => f.collect());
      await f.upstream.whenCount(8);
      const ninth = second.collect();
      await f.store.queued.promise;
      expect(f.upstream.requests).toHaveLength(8);
      await second.gateway.revoke(otherBinding.vm);
      await ninth;
      expect(f.upstream.requests).toHaveLength(8);
      await f.gateway.revoke(f.binding.vm);
      await Promise.all(active);
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
    });

    it('跨await和原生child映射绑定同一可信owner，guest头和输入不能改person/tenant', async () => {
      const f = await setup();
      const child = {
        ...freshCall(f.binding),
        native: {
          ...f.binding.native,
          sessionId: 'child',
          parentSessionId: 'root',
          callId: randomUUID(),
        },
      };
      const second = await gatewayFixture({
        provider: f.native.provider,
        store: f.store,
        binding: child,
        nextBinding: () => child,
      });
      cleanup.push(() => second.close());
      const response = await fetch(second.url + '/v1/stream', {
        method: 'POST',
        headers: {
          'x-allrice-model-contract': '1',
          'x-person-id': randomUUID(),
          'x-tenant-id': randomUUID(),
          'x-vm-epoch': '999',
        },
        body: JSON.stringify({ messages: f.input().messages }),
      });
      await response.text();
      const call = [...f.store.calls.values()][0]!.binding;
      expect(call).toMatchObject({
        vm: f.binding.vm,
        native: {
          sessionId: 'child',
          rootSessionId: 'root',
          parentSessionId: 'root',
        },
      });
      expect(second.checked.length).toBeGreaterThan(3);
      const denied = await fetch(f.url + '/v1/stream', {
        method: 'POST',
        headers: { 'x-allrice-model-contract': '1' },
        body: JSON.stringify({
          messages: f.input().messages,
          personId: randomUUID(),
        }),
      });
      expect(denied.status).toBe(400);
      await denied.text();
      expect(f.upstream.requests).toHaveLength(1);
    });

    it('刷新/重连同一native call持久去重，不产生第二次上游请求', async () => {
      const f = await setup();
      const binding = freshCall(f.binding);
      const second = await gatewayFixture({
        provider: f.native.provider,
        store: f.store,
        nextBinding: () => binding,
      });
      cleanup.push(() => second.close());
      await second.collect();
      const chunks = await second.collect();
      expect(finish(chunks)).toMatchObject({
        reason: { kind: 'error', failure: { code: 'DUPLICATE_CALL' } },
      });
      expect(f.upstream.requests).toHaveLength(1);
    });

    it('每次实际retry和auth-refresh独立落账，不把最终usage套到先前失败', async () => {
      const f = await setup({ firstAttemptStatus: 429 });
      const provider: GatewayProvider = {
        ...f.native.provider,
        async *stream(binding, input, signal) {
          await withGatewayAuthTransaction(async () =>
            (
              await fetch(f.upstream.url + '/refresh', {
                method: 'POST',
                signal: AbortSignal.timeout(15_000),
                body: '{}',
              })
            ).text(),
          );
          await (
            await fetch(f.upstream.url + '/v1/first-attempt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal,
              body: '{}',
            })
          ).text();
          await Promise.resolve();
          yield* f.native.provider.stream(binding, input, signal);
        },
      };
      const second = await gatewayFixture({
        provider,
        store: f.store,
        binding: f.binding,
      });
      cleanup.push(() => second.close());
      await second.collect();
      const rows = [...f.store.rows.values()];
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        kind: 'auth-refresh',
        usage: { totalTokens: null },
      });
      expect(rows[1]).toMatchObject({
        kind: 'model',
        httpStatus: 429,
        usage: { totalTokens: null },
      });
      expect(rows[2]).toMatchObject({
        kind: 'model',
        httpStatus: 200,
        usage: { totalTokens: 15 },
      });
      expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    });

    it('redirect不自动追随，不泄露凭据也不漏记隐藏HTTP尝试', async () => {
      const f = await setup();
      f.upstream.setRedirect();
      const chunks = await f.collect();
      expect(finish(chunks)).toMatchObject({ reason: { kind: 'error' } });
      expect(f.upstream.redirectHits).toBe(0);
      expect(
        [...f.store.rows.values()].every((r) => r.httpStatus === 307),
      ).toBe(true);
    });

    it('撤权信号主动取消真实流，旧epoch延迟revoke不影响新epoch', async () => {
      const f = await setup({ hold: true });
      const active = f.collect();
      await f.upstream.whenCount(1);
      await f.gateway.revoke({ ...f.binding.vm, leaseEpoch: 99 });
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(1);
      f.deny();
      await f.gateway.revoke(f.binding.vm);
      await active;
      await f.upstream.closed;
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
      expect(f.upstream.active).toBe(0);
    });

    it('retains an unconfirmed native join for the exact epoch after its handler finishes', async () => {
      const entered = deferred();
      const joinError = new Error('native iterator release unconfirmed');
      const ownerId = randomUUID();
      const caller = new AbortController().signal;
      const originalFetch = globalThis.fetch;
      let actualIteratorStopped = false;
      const f = await gatewayFixture({
        ownerId,
        authority: {
          async assertCall(_binding, signal) {
            signal.throwIfAborted();
          },
          async authorizeUsage(context) {
            return {
              personId: context.actor.id,
              organizationId: context.organizationId,
            };
          },
          async confirmOwnerStopped(_context, owner) {
            if (owner !== ownerId || !actualIteratorStopped)
              throw new ModelGatewayError('AUTHORIZATION_DENIED');
            return { evidenceRef: 'fixture-observed-iterator-stopped' };
          },
        },
        provider: {
          classify: () => null,
          stream(_binding, _input, signal) {
            return {
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    return new Promise<IteratorResult<StreamChunk>>(
                      (_resolve, reject) => {
                        const abort = () => reject(signal.reason);
                        signal.addEventListener('abort', abort, { once: true });
                        if (signal.aborted) abort();
                        entered.resolve();
                      },
                    );
                  },
                  async return() {
                    actualIteratorStopped = true;
                    throw joinError;
                  },
                };
              },
            };
          },
        },
      });
      const meteredFetch = globalThis.fetch;
      const collecting = f.collect();
      try {
        await entered.promise;
        const revoke = f.gateway.revoke(f.binding.vm);
        await expect(revoke).rejects.toMatchObject({
          code: 'LEDGER_UNAVAILABLE',
        });
        expect(finish(await collecting)).toMatchObject({
          reason: { kind: 'error' },
        });
        await expect(f.gateway.revoke(f.binding.vm)).rejects.toMatchObject({
          code: 'LEDGER_UNAVAILABLE',
          binding: f.binding.vm,
        });
        await expect(
          f.gateway.revoke({ ...f.binding.vm, leaseEpoch: 99 }),
        ).resolves.toBeUndefined();
        await expect(f.gateway.close()).rejects.toBeInstanceOf(AggregateError);
        expect(globalThis.fetch).toBe(meteredFetch);
        const callId = f.store.calls.keys().next().value;
        if (!callId) throw new Error('fixture call was not recorded');
        await expect(
          f.store.tryStartAttempt({
            id: randomUUID(),
            callId,
            ownerId,
            personId: f.binding.vm.personId,
            kind: 'model',
            protocol: 'openai-responses',
          }),
        ).resolves.toBe(true);
        const maintenance = new AbortController();
        const persisted = f.store.reconcileOwner.bind(f.store);
        const persisting = deferred();
        const settleLedger = deferred();
        vi.spyOn(f.store, 'reconcileOwner').mockImplementationOnce(
          async (id, evidence) => {
            persisting.resolve();
            await settleLedger.promise;
            return persisted(id, evidence);
          },
        );
        const recovery = f.gateway.reconcileOwner(
          f.binding.context,
          ownerId,
          maintenance.signal,
        );
        await persisting.promise;
        maintenance.abort();
        try {
          expect(globalThis.fetch).toBe(meteredFetch);
          await expect(f.gateway.close()).rejects.toBeInstanceOf(
            AggregateError,
          );
        } finally {
          settleLedger.resolve();
          await expect(recovery).resolves.toBe(1);
        }
        expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
        await expect(f.gateway.close()).resolves.toBeUndefined();
        expect(globalThis.fetch).toBe(originalFetch);
      } finally {
        await f.gateway
          .close()
          .catch((error: unknown) => {
            if (!(error instanceof AggregateError)) throw error;
          })
          .finally(async () => {
            await closeServer(f.server);
            await Promise.allSettled([collecting]);
            if (actualIteratorStopped)
              await f.gateway.reconcileOwner(
                f.binding.context,
                ownerId,
                caller,
              );
          });
      }
    });

    it('ledger提交失败拒绝成功，未知slot保留，guest不能调用恢复释放', async () => {
      const store = new FixtureStore();
      store.failFinish = true;
      const f = await setup({}, store);
      const chunks = await f.collect();
      expect(finish(chunks)).toMatchObject({
        reason: { kind: 'error', failure: { code: 'LEDGER_UNAVAILABLE' } },
      });
      expect(store.slots.get(f.binding.vm.personId)?.size).toBe(1);
      // The receipt remains unknown in its original ledger, while the
      // independently confirmed transport/transaction join can finish admission.
      expect(f.admission.records.size).toBe(0);
      expect(f.admission.finished).toHaveLength(1);
      const row = [...store.rows.values()][0]!;
      expect(row).toMatchObject({
        outcome: 'unknown',
        usage: { totalTokens: null },
      });
      await expect(
        f.gateway.reconcileOwner(
          f.binding.context,
          row.ownerId,
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(ModelGatewayError);
      expect(store.slots.get(f.binding.vm.personId)?.size).toBe(1);
    });

    it('排队后重新核现权；抢在wait前发生的容量通知不会丢失', async () => {
      const f = await setup({ hold: true });
      const calls = Array.from({ length: 8 }, () => f.collect());
      await f.upstream.whenCount(8);
      const blocked = deferred();
      f.store.beforeStart = async () => {
        f.store.beforeStart = undefined;
        blocked.resolve();
        f.upstream.complete(0);
      };
      const ninth = f.collect();
      await blocked.promise;
      await f.upstream.whenCount(9);
      for (let index = 1; index < 9; index++) f.upstream.complete(index);
      await Promise.all([...calls, ninth]);
      expect(f.store.slots.get(f.binding.vm.personId)?.size).toBe(0);
    });
  },
);

it('joins account observation before releasing gateway admission and reporting the VM drain', async () => {
  const entered = deferred();
  const released = deferred();
  const close = vi.fn(async () => {
    entered.resolve();
    await released.promise;
  });
  const f = await gatewayFixture({
    provider: {
      classify: () => ({ kind: 'model', protocol: 'openai-responses' }),
      async *stream() {
        yield nativeFailure('fixture');
      },
    },
    authority: {
      async assertCall(_binding, signal) {
        signal.throwIfAborted();
      },
      openDelivery: () => ({ signal: new AbortController().signal, close }),
      async assertDeliveryObserved(_binding, signal) {
        signal.throwIfAborted();
      },
      async authorizeUsage() {
        throw Error('unexpected usage request');
      },
      async confirmOwnerStopped() {
        throw Error('unexpected reconciliation request');
      },
    },
  });
  cleanup.push(f.close);
  const response = f.collect();
  try {
    await entered.promise;
    expect(f.admission.records.size).toBe(1);
    expect(f.admission.finished).toHaveLength(0);
    const drained = vi.fn();
    const revocation = f.gateway.revoke(f.binding.vm).then(drained);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(drained).not.toHaveBeenCalled();
    released.resolve();
    await revocation;
    await response;
    expect(close).toHaveBeenCalledOnce();
    expect(f.admission.records.size).toBe(0);
    expect(f.admission.finished).toHaveLength(1);
  } finally {
    released.resolve();
    await response;
  }
});

it.each(['renewed', 'revoked'] as const)(
  'waits for delivery authority after reading usage receipts (%s)',
  async (result) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(native.close);
    const store = new FixtureStore();
    const attempts = store.attempts.bind(store);
    const reading = deferred();
    const releaseReceipt = deferred();
    const checking = deferred();
    const releaseProof = deferred();
    let checkUsage = false;
    vi.spyOn(store, 'attempts').mockImplementation(async (id) => {
      reading.resolve();
      await releaseReceipt.promise;
      return attempts(id);
    });
    const f = await gatewayFixture({
      store,
      provider: native.provider,
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        openDelivery: () => ({
          signal: new AbortController().signal,
          async close() {},
        }),
        async assertDeliveryObserved(_binding, signal) {
          if (checkUsage) {
            checking.resolve();
            await releaseProof.promise;
            if (result === 'revoked')
              throw new ModelGatewayError('AUTHORIZATION_DENIED');
          }
          signal.throwIfAborted();
        },
        async authorizeUsage() {
          throw Error('unexpected usage request');
        },
        async confirmOwnerStopped() {
          throw Error('unexpected reconciliation request');
        },
      },
    });
    cleanup.push(f.close);
    const received: StreamChunk[] = [];
    const stream = (async () => {
      for await (const frame of f.adapter.stream(f.input()))
        received.push(frame);
    })();
    try {
      await reading.promise;
      checkUsage = true;
      releaseReceipt.resolve();
      await Promise.race([
        checking.promise,
        stream.then(() => {
          throw Error('Usage finished without a fresh delivery check');
        }),
      ]);
      expect(received.some(({ type }) => type === 'usage')).toBe(false);
      releaseProof.resolve();
      await stream;
      expect(received.filter(({ type }) => type === 'usage')).toHaveLength(
        result === 'renewed' ? 1 : 0,
      );
    } finally {
      releaseReceipt.resolve();
      releaseProof.resolve();
      await stream;
    }
  },
);

it.each(['logout', 'stalled authority', 'fresh second proof'] as const)(
  'requires fresh authority for a buffered success after admission finishes (%s)',
  async (failure) => {
    const upstream = await upstreamFixture({ tools: true });
    cleanup.push(upstream.close);
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(native.close);
    const admission = new FixtureAdmission();
    const finishing = deferred();
    const release = deferred();
    const complete = admission.finish.bind(admission);
    vi.spyOn(admission, 'finish').mockImplementation(async (permit) => {
      finishing.resolve();
      await release.promise;
      await complete(permit);
    });
    const close = vi.fn(async () => {});
    let finishingCall = false;
    let terminalReads = 0;
    const f = await gatewayFixture({
      provider: native.provider,
      admission,
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
          if (!finishingCall) return;
          if (failure === 'logout')
            throw new ModelGatewayError('AUTHORIZATION_DENIED');
          // An authority read that ignores cancellation cannot authorize a late terminal.
          terminalReads++;
          if (failure === 'stalled authority' || terminalReads === 1)
            await new Promise<void>((resolve) => setTimeout(resolve, 1_025));
        },
        openDelivery: () => ({ signal: new AbortController().signal, close }),
        async assertDeliveryObserved(_binding, signal) {
          signal.throwIfAborted();
        },
        async authorizeUsage() {
          throw Error('unexpected usage request');
        },
        async confirmOwnerStopped() {
          throw Error('unexpected reconciliation request');
        },
      },
    });
    cleanup.push(f.close);
    const response = f.collect();
    try {
      await finishing.promise;
      expect(close).toHaveBeenCalledOnce();
      finishingCall = true;
    } finally {
      release.resolve();
    }
    const events = await response;
    expect(events.some(({ type }) => type === 'tool-call-delta')).toBe(true);
    if (failure === 'fresh second proof') {
      expect(terminalReads).toBe(2);
      expect(events.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'tool-calls' },
      });
      return;
    }
    expect(events.filter(({ type }) => type === 'finish')).toEqual([
      expect.objectContaining({
        reason: expect.objectContaining({
          kind: 'error',
          failure: expect.objectContaining({
            code:
              failure === 'logout' ? 'AUTHORIZATION_DENIED' : 'PROVIDER_FAILED',
          }),
        }),
      }),
    ]);
  },
);

it.each(['allowed', 'revoked'] as const)(
  'guards settled usage and finish together after the admission join (%s)',
  async (permission) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(native.close);
    const joined = deferred();
    const release = deferred();
    const writes: string[][] = [];
    const original = ServerResponse.prototype.write;
    const hook = vi
      .spyOn(ServerResponse.prototype, 'write')
      .mockImplementation(function (this: ServerResponse, chunk, ...args) {
        if (
          typeof chunk === 'string' &&
          this.req.url === '/v1/stream' &&
          chunk.startsWith('{"type":')
        )
          writes.push(
            chunk
              .trimEnd()
              .split('\n')
              .map((line) => JSON.parse(line).type),
          );
        return Reflect.apply(original, this, [chunk, ...args]);
      });
    const closed = vi.fn(async () => {});
    const guard = vi.fn(() => {});
    const store = new FixtureStore();
    const admission = new FixtureAdmission();
    try {
      const f = await gatewayFixture({
        store,
        admission,
        provider: native.provider,
        authority: {
          async assertCall(_binding, signal) {
            signal.throwIfAborted();
          },
          openDelivery: () => ({
            signal: new AbortController().signal,
            close: closed,
            async deliverTerminal(active, send) {
              expect(closed).toHaveBeenCalledOnce();
              expect(admission.finished).toHaveLength(1);
              expect([...store.rows.values()]).toMatchObject([
                { outcome: 'closed' },
              ]);
              joined.resolve();
              await release.promise;
              active.throwIfAborted();
              if (permission === 'revoked')
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              await send(guard);
            },
          }),
          async authorizeUsage() {
            throw Error('Unexpected fixture usage request');
          },
          async confirmOwnerStopped() {
            throw Error('Unexpected fixture reconciliation');
          },
        },
      });
      cleanup.push(f.close);
      const receiving = Promise.allSettled([f.collect()]);
      try {
        await Promise.race([
          joined.promise,
          receiving.then(() => {
            throw Error(
              'Stream ended before the terminal authorization joined',
            );
          }),
        ]);
        expect(writes.flat()).not.toContain('usage');
        expect(writes.flat()).not.toContain('finish');
      } finally {
        release.resolve();
      }
      const [outcome] = await receiving;
      if (permission === 'allowed') {
        expect(outcome?.status).toBe('fulfilled');
        expect(writes.at(-1)).toEqual(['usage', 'finish']);
        expect(guard).toHaveBeenCalledOnce();
      } else {
        expect(writes.flat()).not.toContain('usage');
        expect(writes.flat()).not.toContain('finish');
        expect(guard).not.toHaveBeenCalled();
      }
      expect(upstream.requests).toHaveLength(1);
    } finally {
      hook.mockRestore();
    }
  },
);

it('joins a backpressured terminal write when its new observation is revoked', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const receipt = deferred<ServerResponse>();
  const revoked = new AbortController();
  let response: ServerResponse | undefined;
  let terminalWrites = 0;
  const original = ServerResponse.prototype.write;
  const write = vi
    .spyOn(ServerResponse.prototype, 'write')
    .mockImplementation(function (this: ServerResponse, chunk, ...args) {
      const accepted = Reflect.apply(original, this, [chunk, ...args]);
      if (
        typeof chunk !== 'string' ||
        !chunk.split('\n').some((line) => line.startsWith('{"type":"finish"'))
      )
        return accepted;
      terminalWrites++;
      receipt.resolve(this);
      return false;
    });
  try {
    const f = await gatewayFixture({
      provider: native.provider,
      authority: {
        openDelivery: () => ({
          signal: new AbortController().signal,
          async close() {},
          async deliverTerminal(_active, send) {
            await send(() => {}, revoked.signal);
          },
        }),
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        async authorizeUsage() {
          throw Error('unexpected usage request');
        },
        async confirmOwnerStopped() {
          throw Error('unexpected reconciliation request');
        },
      },
    });
    cleanup.push(f.close);
    const collected = f.collect();
    void collected.catch(() => {});
    response = await receipt.promise;
    expect(response?.writableEnded).toBe(false);
    const closed = once(response!, 'close', {
      signal: AbortSignal.timeout(1000),
    });
    revoked.abort(new ModelGatewayError('AUTHORIZATION_DENIED'));
    await closed;
    await collected.catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      const failure = (error as Error).cause;
      const socket = failure instanceof TypeError ? failure.cause : failure;
      expect(socket).toMatchObject({ code: 'UND_ERR_SOCKET' });
    });
    expect(terminalWrites).toBe(1);
    expect(f.admission.finished).toHaveLength(1);
  } finally {
    response?.emit('drain');
    write.mockRestore();
  }
});

it.each([
  ['delivery-authorization', 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED', 'Error'],
  ['prepare-call', 'UNSUPPORTED_REASONING_EFFORT', 'LlmError'],
  ['register-attempt', '40001', 'PostgresError'],
  ['dispatch-authorization', '55P03', 'PostgresError'],
] as const)(
  'logs a redacted %s failure for an already claimed call',
  async (stage, code, errorName) => {
    const secret = 'must-not-log-fixture-token';
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new FixtureStore();
    const provider = 'openai-codex',
      model = 'gpt-6.2-sol';
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const classify = () => ({
      kind: 'model' as const,
      protocol: 'openai-responses' as const,
    });
    if (stage === 'register-attempt') {
      vi.spyOn(store, 'tryStartAttempt').mockRejectedValueOnce(
        Object.assign(Error(secret), { name: 'PostgresError', code }),
      );
    }
    const native = createDshGatewayProvider(
      {
        async prepareCall(config) {
          if (stage === 'prepare-call')
            throw new LlmError(secret, code, {
              requestId: ProviderRequestId(secret),
            });
          return {
            config,
            adapterDefaults: {},
            retryPolicy: resolveRetryPolicy(undefined, 'gateway fixture'),
            stream: async function* ({ signal }) {
              await fetch(upstream.url + '/v1/stream', {
                method: 'POST',
                signal,
              });
              yield nativeFailure('fixture');
            },
          };
        },
      },
      { provider, model, classify, transport: 'sse' },
    );
    try {
      const f = await gatewayFixture({
        provider:
          stage === 'dispatch-authorization'
            ? {
                ...native,
                async assertDispatchCurrent() {
                  throw Object.assign(Error(secret), {
                    name: 'PostgresError',
                    code,
                  });
                },
              }
            : native,
        store,
        binding: { ...modelBinding(), provider, model },
        authority: {
          openDelivery: () => ({
            signal: new AbortController().signal,
            close: async () => {},
          }),
          async assertCall(_binding, signal) {
            signal.throwIfAborted();
            if (stage === 'delivery-authorization' && store.calls.size)
              throw Error(code, { cause: Error(secret) });
          },
          async assertDeliveryObserved(_binding, signal) {
            signal.throwIfAborted();
          },
          async authorizeUsage() {
            throw Error('unexpected usage request');
          },
          async confirmOwnerStopped() {
            throw Error('unexpected reconciliation request');
          },
        },
      });
      cleanup.push(f.close);
      const chunks = await f.collect();
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'PROVIDER_FAILED',
            message: 'Host model gateway request failed',
          },
        },
      });
      expect(store.calls.size).toBe(1);
      if (stage === 'dispatch-authorization')
        expect([...store.rows.values()]).toMatchObject([
          { dispatchObserved: false, httpStatus: null },
        ]);
      else expect(store.rows.size).toBe(0);
      expect(upstream.requests).toHaveLength(0);
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        '[model-gateway] request checkpoint failed',
        {
          stage,
          code,
          errorName,
          ...(stage === 'dispatch-authorization' && {
            dispatchPhase: 'credential',
          }),
          callId: store.calls.keys().next().value,
        },
      );
      expect(JSON.stringify(chunks)).not.toContain(secret);
    } finally {
      logged.mockRestore();
    }
  },
);

it.each([
  'memory-context',
  'file-references',
  'provider-selection',
  'claim-call',
] as const)(
  'logs a redacted %s failure before a provider attempt',
  async (stage) => {
    const secret = 'private fixture text';
    const failure = Object.assign(Error(secret), {
      name: 'PostgresError',
      code: '40001',
    });
    const fail = async () => {
      throw failure;
    };
    const store = new FixtureStore();
    if (stage === 'claim-call')
      vi.spyOn(store, 'claimCall').mockRejectedValueOnce(failure);
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const binding = modelBinding();
      const f = await gatewayFixture({
        nextBinding: () => binding,
        provider:
          stage === 'provider-selection'
            ? () => {
                throw failure;
              }
            : {
                classify: () => null,
                async *stream() {
                  yield nativeFailure('Unexpected provider dispatch');
                },
              },
        store,
        ...(stage === 'memory-context' && { readTrustedContext: fail }),
        ...(stage === 'file-references' && { prepareReferences: fail }),
      });
      cleanup.push(f.close);
      const chunks = await f.collect();
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'PROVIDER_FAILED' } },
      });
      expect(store.calls.size).toBe(0);
      expect(store.rows.size).toBe(0);
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        '[model-gateway] request checkpoint failed',
        {
          stage,
          code: '40001',
          errorName: 'PostgresError',
          ...(stage === 'memory-context' && { sealPhase: 'reader' }),
          nativeCallId: binding.native.callId,
        },
      );
      expect(JSON.stringify(chunks)).not.toContain(secret);
    } finally {
      logged.mockRestore();
    }
  },
);

it.each([
  [
    'MEMORY_CONTEXT_UNAVAILABLE',
    'private name',
    'MEMORY_CONTEXT_UNAVAILABLE',
    'Error',
  ],
  ['private request text', 'ZodError', 'SCHEMA_INVALID', 'ZodError'],
  ['private request text', 'private name', 'UNKNOWN', 'Error'],
] as const)(
  'reports memory seal failure %s (%s) without logging arbitrary names or messages',
  async (message, name, code, errorName) => {
    const binding = modelBinding();
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stream = vi.fn(async function* () {
      yield nativeFailure('Unexpected provider dispatch');
    });
    const failure = Object.assign(Error(message, { cause: Error('private') }), {
      name,
      code: 'private raw code',
    });
    try {
      const f = await gatewayFixture({
        nextBinding: () => binding,
        provider: { classify: () => null, stream },
        async readTrustedContext() {
          throw failure;
        },
      });
      cleanup.push(f.close);
      expect((await f.collect()).at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'PROVIDER_FAILED' } },
      });
      expect(stream).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        '[model-gateway] request checkpoint failed',
        {
          stage: 'memory-context',
          code,
          errorName,
          sealPhase: 'reader',
          nativeCallId: binding.native.callId,
        },
      );
    } finally {
      logged.mockRestore();
    }
  },
);

it.each([
  ['short-read capacity', '53300', 'Error'],
  ['driver connect timeout', 'CONNECT_TIMEOUT', 'Error'],
  [
    'unconfirmed admission commit',
    'VM_ADMISSION_COMMIT_NOT_CONFIRMED',
    'Error',
  ],
  ['wrapped SQLSTATE', 'XX000', 'AggregateError'],
  ['wrapped deadline', 'TIMEOUT', 'Error'],
  ['private SQLSTATE lookalike', 'UNKNOWN', 'Error'],
  ['cyclic unknown cause', 'UNKNOWN', 'Error'],
] as const)(
  'preserves the safe diagnostic for %s at gateway admission',
  async (scenario, code, errorName) => {
    const secret = 'must-not-log-fixture-token';
    const privateError = Error(secret);
    let failure: Error;
    switch (scenario) {
      case 'short-read capacity':
        failure = Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
          code: '53300',
          cause: privateError,
        });
        break;
      case 'driver connect timeout':
        failure = Object.assign(privateError, { code: 'CONNECT_TIMEOUT' });
        break;
      case 'unconfirmed admission commit':
        failure = Error(code, { cause: privateError });
        break;
      case 'wrapped SQLSTATE': {
        const original = Object.assign(privateError, {
          name: 'PostgresError',
          code: 'XX000',
        });
        failure = new AggregateError(
          [original, Error(secret)],
          'VM_ADMISSION_ROLLBACK_FAILED',
          { cause: original },
        );
        break;
      }
      case 'wrapped deadline':
        failure = Error(secret, {
          cause: new DOMException(secret, 'TimeoutError'),
        });
        break;
      case 'private SQLSTATE lookalike':
        failure = Error(secret, {
          cause: Object.assign(privateError, {
            name: 'PostgresError',
            code: 'XXABC',
          }),
        });
        break;
      case 'cyclic unknown cause':
        failure = Object.assign(privateError, {
          code: secret,
          cause: privateError,
        });
        break;
    }
    const admission = new FixtureAdmission();
    vi.spyOn(admission, 'admit').mockRejectedValueOnce(failure);
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const binding = modelBinding();
      const stream = vi.fn(async function* () {
        yield nativeFailure('Unexpected provider dispatch');
      });
      const f = await gatewayFixture({
        nextBinding: () => binding,
        provider: { classify: () => null, stream },
        admission,
      });
      cleanup.push(f.close);
      const response = await fetch(f.url + '/v1/stream', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
        },
        body: JSON.stringify({ messages: f.input().messages }),
      });
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'PROVIDER_FAILED' } },
      });
      expect(body).not.toContain(secret);
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        '[model-gateway] request checkpoint failed',
        {
          stage: 'gateway-admission',
          code,
          errorName,
          nativeCallId: binding.native.callId,
        },
      );
      expect(stream).not.toHaveBeenCalled();
      expect(f.store.calls.size).toBe(0);
      expect(admission.records.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  },
);

it('attributes an admission release failure after confirmed upstream completion', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const admission = new FixtureAdmission();
  admission.failFinish = true;
  const store = new FixtureStore();
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const f = await gatewayFixture({
      provider: native.provider,
      admission,
      store,
    });
    cleanup.push(f.close);
    expect((await f.collect()).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'LEDGER_UNAVAILABLE' } },
    });
    expect(upstream.requests).toHaveLength(1);
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      '[model-gateway] request checkpoint failed',
      {
        stage: 'admission-finish',
        code: 'LEDGER_UNAVAILABLE',
        errorName: 'ModelGatewayError',
        callId: store.calls.keys().next().value,
      },
    );
  } finally {
    logged.mockRestore();
  }
});

it('attributes a memory-expanded input limit to composition', async () => {
  const binding = modelBinding();
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const providerStream = vi.fn(async function* () {
      yield nativeFailure('Unexpected provider dispatch');
    });
    const f = await gatewayFixture({
      nextBinding: () => binding,
      provider: { classify: () => null, stream: providerStream },
      readTrustedContext: async () => 'x'.repeat(8 * 1024 * 1024),
    });
    cleanup.push(f.close);
    await expect(f.collect()).rejects.toMatchObject({
      failure: { code: 'INPUT_TOO_LARGE' },
    });
    expect(providerStream).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      '[model-gateway] request checkpoint failed',
      {
        stage: 'compose-input',
        code: 'INPUT_TOO_LARGE',
        errorName: 'ModelGatewayError',
        nativeCallId: binding.native.callId,
      },
    );
  } finally {
    logged.mockRestore();
  }
});

it('does not start a delivery proof while the Host is still preparing the first Codex request', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const entered = deferred();
  const release = deferred();
  const observationStarted = vi.fn();
  const assertedBeforeDispatch = vi.fn();
  const close = vi.fn(async () => {});
  const store = new FixtureStore();
  const f = await gatewayFixture({
    store,
    binding: {
      ...modelBinding(),
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
    },
    provider: {
      ...native.provider,
      async *stream(binding, input, signal) {
        entered.resolve();
        await release.promise;
        yield* native.provider.stream(
          {
            ...binding,
            provider: native.route.provider,
            model: native.route.model,
          },
          input,
          signal,
        );
      },
    },
    authority: {
      async assertCall(_binding, active) {
        active.throwIfAborted();
        if (store.calls.size && store.rows.size === 0) assertedBeforeDispatch();
      },
      openDelivery: () => ({ signal: new AbortController().signal, close }),
      async assertDeliveryObserved(_binding, active) {
        active.throwIfAborted();
        observationStarted();
      },
      async authorizeUsage() {
        throw Error('unexpected usage request');
      },
      async confirmOwnerStopped() {
        throw Error('unexpected reconciliation request');
      },
    },
  });
  cleanup.push(f.close);
  const collect = f.collect();
  try {
    await entered.promise;
    expect(store.calls.size).toBe(1);
    expect(store.rows.size).toBe(0);
    expect(observationStarted).not.toHaveBeenCalled();
    release.resolve();
    expect((await collect).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    expect(assertedBeforeDispatch).toHaveBeenCalled();
    expect(observationStarted).toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await collect;
  }
});

it('blocks a first model write when the account changes after the attempt is registered', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const reached = deferred();
  const release = deferred();
  const close = vi.fn(async () => {});
  let revoked = false;
  const f = await gatewayFixture({
    provider: {
      ...native.provider,
      async assertDispatchCurrent() {
        reached.resolve();
        await release.promise;
      },
    },
    authority: {
      async assertCall(_binding, signal) {
        signal.throwIfAborted();
      },
      openDelivery: () => ({ signal: new AbortController().signal, close }),
      async assertDeliveryObserved(_binding, signal) {
        signal.throwIfAborted();
        if (revoked) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      },
      async authorizeUsage() {
        throw Error('unexpected usage request');
      },
      async confirmOwnerStopped() {
        throw Error('unexpected reconciliation request');
      },
    },
  });
  cleanup.push(f.close);
  const response = f.collect();
  try {
    await reached.promise;
    expect(f.store.rows.size).toBe(1);
    revoked = true;
    release.resolve();
    expect((await response).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AUTHORIZATION_DENIED' } },
    });
    expect(upstream.requests).toHaveLength(0);
    expect([...f.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, httpStatus: null },
    ]);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await response;
  }
});

it.each([
  'current',
  'renewed',
  'revoked',
  'renewed before schedule',
  'settled change in preparation',
] as const)(
  'only enters the scheduled first-write grant with a current observation (%s)',
  async (state) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    let wireBytes = 0;
    upstream.server.on('connection', (socket) => {
      socket.on('data', (chunk) => {
        wireBytes += chunk.byteLength;
      });
    });
    const provider = await memoryProvider(upstream.url);
    const binding = modelBinding();
    const nativeAttemptId = 'private-fixture-attempt';
    const settledChange = state === 'settled change in preparation';
    const delivery = new AbortController();
    let revision = 0;
    let current = false;
    let preparations = 0;
    let observations = 0;
    const grant = vi.fn<
      NonNullable<ModelGatewayAuthority['withAccountModelDispatch']>
    >(async (_binding, signal, _route, _effort, write) => {
      signal.throwIfAborted();
      expect(current).toBe(true);
      if (state === 'renewed before schedule' && observations === 1)
        current = false;
      await write();
    });
    const schedule = vi.fn<
      NonNullable<ModelGatewayAuthority['withScheduledDispatch']>
    >(async (_binding, signal, write) => {
      expect(current).toBe(true);
      expect(observations).toBe(state === 'current' || settledChange ? 1 : 2);
      expect(preparations).toBe(state === 'current' ? 1 : 2);
      await write(signal);
    });
    const f = await gatewayFixture({
      provider,
      binding: {
        ...binding,
        native: {
          ...binding.native,
          attemptId: nativeAttemptId,
          scheduledMessageIds: ['fixture-reminder'],
        },
      },
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        openDelivery: () => ({
          signal: delivery.signal,
          canDispatch: () => current,
          ...(settledChange && {
            async firstWriteProof() {
              const observed = revision;
              return () => ({
                reason:
                  observed === revision
                    ? undefined
                    : ('proof_changed' as const),
                pending: false,
                changePending: false,
              });
            },
          }),
          async close() {},
        }),
        async assertDeliveryObserved(_binding, signal) {
          signal.throwIfAborted();
          observations++;
          current = true;
        },
        async withFirstWritePreparation(_binding, signal, write, checkpoint) {
          signal.throwIfAborted();
          if (settledChange && preparations === 0) revision++;
          if (
            ++preparations === 1 &&
            (state === 'renewed' || state === 'revoked')
          ) {
            current = false;
            if (state === 'revoked')
              delivery.abort(new ModelGatewayError('AUTHORIZATION_DENIED'));
          }
          if (settledChange) checkpoint!.assertProofCurrent!();
          await write();
        },
        withAccountModelDispatch: grant,
        withScheduledDispatch: schedule,
        async authorizeUsage() {
          throw Error('Unexpected fixture usage request');
        },
        async confirmOwnerStopped() {
          throw Error('Unexpected fixture reconciliation');
        },
      },
    });
    cleanup.push(f.close);
    const records: unknown[][] = [];
    const info = vi
      .spyOn(console, 'info')
      .mockImplementation((...args: unknown[]) => {
        records.push(args);
      });
    const events = await f.collect().finally(() => info.mockRestore());
    if (settledChange) {
      expect(records).toContainEqual([
        '[model-gateway] first-write recovered',
        expect.objectContaining({
          nativeAttemptId: createHash('sha256')
            .update(nativeAttemptId)
            .digest('hex'),
          retryReason: 'proof_changed',
          retryCount: 1,
          enqueued: true,
          wroteBody: true,
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain(nativeAttemptId);
    }
    const accepted = state !== 'revoked';
    if (accepted)
      expect(finish(events)).toMatchObject({ reason: { kind: 'stop' } });
    expect(grant).toHaveBeenCalledTimes(
      state === 'renewed before schedule' ? 2 : accepted ? 1 : 0,
    );
    expect(schedule).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(upstream.requests).toHaveLength(accepted ? 1 : 0);
    if (state === 'revoked') expect(wireBytes).toBe(0);
    expect([...f.store.rows.values()]).toMatchObject([
      { dispatchObserved: accepted },
    ]);
  },
);

it.each([false, true])(
  'joins the acquired socket when first-write grants refuse the body (socket drops after retries: %s)',
  async (repeated) => {
    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(native.close);
    const connect = buildConnector({ allowH2: false });
    let closed = false;
    let disconnect: (() => void) | undefined;
    const dispatcher = new Agent({
      connect(options, callback) {
        connect(options, (error, socket) => {
          if (error) {
            callback(error, null);
            return;
          }
          socket!.once('close', () => {
            closed = true;
          });
          disconnect = () => socket!.destroy();
          callback(null, socket!);
        });
      },
    });
    cleanup.push(() => dispatcher.destroy());
    const admission = new FixtureAdmission();
    const finish = admission.finish.bind(admission);
    const finished = vi
      .spyOn(admission, 'finish')
      .mockImplementation((permit) => {
        expect(closed).toBe(true);
        return finish(permit);
      });
    const store = new FixtureStore();
    const finishAttempt = store.finishAttempt.bind(store);
    vi.spyOn(store, 'finishAttempt').mockImplementation((receipt) => {
      expect(closed).toBe(true);
      return finishAttempt(receipt);
    });
    let grants = 0;
    let current = true;
    const f = await gatewayFixture({
      admission,
      store,
      provider: {
        ...native.provider,
        requireTransportProof: true,
        fetchOwned: (fetch, input, init) => {
          const owned = { ...init, dispatcher };
          return fetch(input, owned);
        },
      },
      authority: {
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
        },
        openDelivery: () => ({
          signal: new AbortController().signal,
          canDispatch: () => current,
          ...(repeated && {
            async deliver(
              _signal: AbortSignal,
              write: (assertObserved: () => void) => Promise<void>,
            ) {
              await write(() => {});
            },
          }),
          async close() {},
        }),
        async assertDeliveryObserved(_binding, signal) {
          signal.throwIfAborted();
          current = true;
        },
        async withAccountModelDispatch(
          _binding,
          _signal,
          _route,
          _effort,
          write,
        ) {
          grants++;
          if (repeated && grants === 3) disconnect!();
          current = false;
          await write();
        },
        async authorizeUsage() {
          throw Error('Unexpected fixture usage request');
        },
        async confirmOwnerStopped() {
          throw Error('Unexpected fixture reconciliation');
        },
      },
    });
    cleanup.push(f.close);
    expect((await f.collect()).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error' },
    });
    expect(upstream.requests).toHaveLength(0);
    expect(grants).toBe(repeated ? 3 : 2);
    expect(finished).toHaveBeenCalledOnce();
    expect(f.admission.records.size).toBe(0);
    expect([...f.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, httpStatus: null, outcome: 'failed' },
    ]);
  },
);

it('rechecks after empty text, reasoning, and tool frames before model content', async () => {
  const upstream = await upstreamFixture();
  cleanup.push(upstream.close);
  const native = await nativeProviderFixture(upstream.url);
  cleanup.push(native.close);
  const release = deferred();
  let revoked = false;
  const f = await gatewayFixture({
    provider: {
      ...native.provider,
      async *stream(...args) {
        let framed = false;
        for await (const chunk of native.provider.stream(...args)) {
          if (!framed && chunk.type === 'text-delta') {
            framed = true;
            yield { type: 'text-delta', index: 99, text: '' };
            yield { type: 'reasoning-delta', index: 100, text: '\n\n' };
            yield {
              type: 'block-end',
              index: 100,
              block: { type: 'reasoning', text: '' },
            };
            yield {
              type: 'tool-call-delta',
              index: 101,
              id: ToolCallId(''),
              argumentsDelta: '',
            };
            yield {
              type: 'block-end',
              index: 101,
              block: {
                type: 'tool-call',
                id: ToolCallId(''),
                name: '',
                arguments: '',
              },
            };
            await release.promise;
          }
          yield chunk;
        }
      },
    },
    authority: {
      async assertCall(_binding, signal) {
        signal.throwIfAborted();
        if (revoked) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      },
      openDelivery: () => ({
        signal: new AbortController().signal,
        async close() {},
      }),
      async assertDeliveryObserved() {},
      async authorizeUsage() {
        throw Error('unexpected usage request');
      },
      async confirmOwnerStopped() {
        throw Error('unexpected reconciliation request');
      },
    },
  });
  cleanup.push(f.close);
  try {
    for await (const chunk of f.adapter.stream(f.input())) {
      if (chunk.type === 'block-end' && chunk.index === 101) {
        revoked = true;
        release.resolve();
      }
      if (chunk.type === 'text-delta') expect(chunk.text).toBe('');
      if (chunk.type === 'finish')
        expect(chunk.reason).toMatchObject({
          kind: 'error',
          failure: { code: 'AUTHORIZATION_DENIED' },
        });
    }
    expect(revoked).toBe(true);
    expect(upstream.requests).toHaveLength(1);
  } finally {
    release.resolve();
  }
});
