import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Llm, {
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmRuntime,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import { Context } from '@deepseek-ai/cordis';
import {
  createDshGatewayProvider,
  GatewayLlmAdapter,
  registerManagedGatewayAdapter,
} from './dsh-provider.ts';
import { createNativeModelCallReferences } from './native-call-reference.ts';
import {
  MODEL_CALL_REFERENCE_HEADER,
  MODEL_MATERIAL_DISCLOSURE_HEADER,
  type GatewayProvider,
} from './contract.ts';
import { gatewayFixture, modelBinding } from './gateway.fixture.ts';

afterEach(() => vi.unstubAllGlobals());

const endpoint = 'http://vm-egress.invalid:39001/v1/stream';
const chunks: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'Synthetic rice price.' },
  {
    type: 'block-end',
    index: 0,
    block: { type: 'text', text: 'Synthetic rice price.' },
  },
  { type: 'finish', reason: { kind: 'stop' } },
];
function input(): GenerateOptions {
  return {
    provider: 'host-gateway',
    model: 'fixture-model',
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: '请查一下今天的大米价格。' }],
      },
    ],
    system: 'Synthetic managed model test.',
    temperature: 0.5,
    maxTokens: 512,
    signal: new AbortController().signal,
  };
}

it.each([
  ['assistant', 'compaction'],
  ['assistant', 'session-title'],
  ['compaction', 'session-title'],
  ['session-title', undefined],
] as const)(
  'rejects a %s attempt with mismatched purpose %s before metering',
  async (attemptKind, purpose) => {
    const binding = modelBinding();
    const provider = vi.fn<() => GatewayProvider>();
    const f = await gatewayFixture({
      binding: { ...binding, native: { ...binding.native, attemptKind } },
      provider,
    });
    try {
      expect(await f.collect({ ...f.input(), purpose })).toMatchObject([
        {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'BINDING_INVALID' } },
        },
      ]);
      expect(provider).not.toHaveBeenCalled();
      expect(f.store.calls.size).toBe(0);
      expect(f.store.rows.size).toBe(0);
    } finally {
      await f.close();
    }
  },
);

it.each([
  {
    kind: 'session-title',
    purpose: 'session-title',
    reasoning: true,
    expected: 'low',
  },
  {
    kind: 'compaction',
    purpose: 'compaction',
    reasoning: true,
    expected: 'xhigh',
  },
  {
    kind: 'compaction',
    purpose: 'compaction',
    reasoning: false,
    expected: undefined,
  },
  { kind: 'assistant', purpose: undefined, reasoning: true, expected: 'xhigh' },
] as const)(
  'passes $kind with the exact route effort ($expected)',
  async ({ kind, purpose, reasoning, expected }) => {
    const base = modelBinding();
    const selection = reasoning
      ? {
          connectionId: 'fixture-connection',
          reasoningEffort: 'xhigh' as const,
        }
      : undefined;
    const call = {
      ...base,
      native: { ...base.native, attemptKind: kind },
      accountModelSelection: selection,
    };
    const send = vi.fn(async function* () {
      yield chunks.at(-1)!;
    });
    const prepareCall = vi.fn<LlmRuntime['prepareCall']>(async (config) => ({
      config,
      retryPolicy: resolveRetryPolicy(
        { mode: 'normal', maxRetries: 0 },
        'test',
      ),
      adapterDefaults: {},
      stream: send,
    }));
    const readInfo = vi.fn(async () => ({
      provider: call.provider,
      id: call.model,
      name: call.model,
      ...(reasoning && {
        reasoning: {
          efforts: ['low', 'high', 'xhigh'].map((id) => ({
            id: ReasoningEffortId(id),
            name: id,
          })),
        },
      }),
    }));
    const gateway = createDshGatewayProvider(
      { prepareCall },
      {
        provider: call.provider,
        model: call.model,
        transport: 'sse',
        classify: () => null,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      readInfo,
    );
    const request = {
      ...input(),
      messages: [
        {
          role: 'user' as const,
          content: [
            {
              type: 'text' as const,
              text: '帮我给这个项目起个标题，再压缩成一段摘要。',
            },
          ],
        },
      ],
      purpose,
      reasoningEffort: reasoning ? ReasoningEffortId('xhigh') : undefined,
    };
    const bindEffort = vi.fn();
    for await (const chunk of gateway.stream(
      call,
      request,
      request.signal!,
      undefined,
      undefined,
      bindEffort,
    ))
      expect(chunk).toBe(chunks.at(-1));
    expect(bindEffort).toHaveBeenCalledExactlyOnceWith(expected);
    expect(bindEffort.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0]!,
    );
    expect(readInfo).toHaveBeenCalledTimes(kind === 'session-title' ? 1 : 0);
    expect(prepareCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: call.provider, model: call.model }),
      request.signal,
    );
    expect(prepareCall.mock.calls[0]![0].reasoningEffort).toBe(expected);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ purpose, reasoningEffort: expected }),
    );
    expect(call.accountModelSelection).toEqual(selection);
  },
);

async function collect(adapter: GatewayLlmAdapter, options: GenerateOptions) {
  const result: StreamChunk[] = [];
  for await (const chunk of adapter.stream(options)) result.push(chunk);
  return result;
}

describe('guest adapter VM-local egress capability (synthetic fetch only)', () => {
  it.each([
    { label: 'without a capability', capability: undefined },
    { label: 'with a capability', capability: 'synthetic-vm-epoch-capability' },
  ])('forwards the native call $label', async ({ capability }) => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n',
        ),
      );
    vi.stubGlobal('fetch', transport);
    const options = input();
    const adapter =
      capability === undefined
        ? new GatewayLlmAdapter(endpoint)
        : new GatewayLlmAdapter(endpoint, capability);

    expect(await collect(adapter, options)).toEqual(chunks);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init!.signal).toBe(options.signal);
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      'content-type': 'application/json',
      'x-allrice-model-contract': '1',
      ...(capability === undefined
        ? {}
        : { authorization: 'Bearer ' + capability }),
    });
    expect(JSON.parse(init!.body as string)).toEqual({
      messages: options.messages,
      system: options.system,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
    });
    if (capability !== undefined) {
      expect(String(url)).not.toContain(capability);
      expect(init!.body).not.toContain(capability);
    }
  });

  it.each(['', 'wrong-synthetic-capability'])(
    'does not repair or retry a denied local capability %j',
    async (capability) => {
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ code: 'DENIED' }), { status: 403 }),
        );
      vi.stubGlobal('fetch', transport);

      await expect(
        collect(new GatewayLlmAdapter(endpoint, capability), input()),
      ).rejects.toMatchObject({ code: 'TRANSPORT' });
      expect(transport).toHaveBeenCalledTimes(1);
      const [url, init] = transport.mock.calls[0]!;
      expect(url).toBe(endpoint);
      expect(init!.headers).toMatchObject({
        authorization: 'Bearer ' + capability,
      });
    },
  );
});

it('registers a managed native DSH route and redeems the exact host call once', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(Llm);
  await fiber;
  const controller = new AbortController();
  const binding = modelBinding();
  const expected = structuredClone(binding);
  const call = new AbortController();
  const authority = { assertCall: vi.fn(async () => {}) };
  const refs = createNativeModelCallReferences(authority, controller.signal);
  const ref = await refs.issue(binding, call.signal);
  binding.context.sessionId = 'changed-after-issue';

  const resolve = vi.fn(async () => ref);
  const request = vi.fn<typeof fetch>(async (_url, init) => {
    const header = new Headers(init?.headers).get(MODEL_CALL_REFERENCE_HEADER);
    expect(header).toBe(ref);
    expect(String(init?.body)).not.toContain(ref);
    expect(String(init?.body)).not.toContain(expected.execution.runId);
    await expect(
      refs.resolveCall(
        { [MODEL_CALL_REFERENCE_HEADER]: ref },
        { ...expected.vm, leaseEpoch: expected.vm.leaseEpoch + 1 },
        call.signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    await expect(
      refs.resolveCall(
        { [MODEL_CALL_REFERENCE_HEADER]: ref },
        expected.vm,
        call.signal,
      ),
    ).resolves.toEqual(expected);
    return new Response(
      chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n',
    );
  });
  vi.stubGlobal('fetch', request);
  try {
    const route = { provider: 'host-gateway', model: 'fixture-model' };
    registerManagedGatewayAdapter(ctx.llm, {
      origin: 'http://127.0.0.1:12345',
      capability: 'a'.repeat(43),
      route: { ...route, resolveCallReference: resolve },
    });
    const options = input();
    const selected = await ctx.llm.prepareCall(
      {
        ...route,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
      },
      call.signal,
    );
    const sessionId = expected.native.sessionId as GenerateOptions['sessionId'];
    const received = [];
    for await (const chunk of selected.stream({
      ...options,
      ...selected.config,
      sessionId,
    }))
      received.push(chunk);
    expect(received).toEqual(chunks);
    expect(resolve).toHaveBeenCalledWith(
      { ...route, sessionId },
      expect.any(AbortSignal),
    );
    expect(authority.assertCall).toHaveBeenCalledExactlyOnceWith(
      expected,
      expect.any(AbortSignal),
    );
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      refs.resolveCall(
        { [MODEL_CALL_REFERENCE_HEADER]: ref },
        expected.vm,
        call.signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  } finally {
    controller.abort();
    await fiber.dispose();
  }
});

it('refuses guessed and revoked references and does not fetch without an exact selection', async () => {
  const lifetime = new AbortController();
  const call = new AbortController();
  const binding = modelBinding();
  const refs = createNativeModelCallReferences(
    { assertCall: async () => {} },
    lifetime.signal,
  );
  const issued = await refs.issue(binding, call.signal);
  call.abort();
  for (const ref of [issued, 'a'.repeat(43), [issued, issued], undefined])
    await expect(
      refs.resolveCall(
        { [MODEL_CALL_REFERENCE_HEADER]: ref },
        binding.vm,
        lifetime.signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });

  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const resolveCallReference = vi.fn(async () => '');
  const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
    provider: 'host-gateway',
    model: 'fixture-model',
    resolveCallReference,
  });
  await expect(collect(adapter, input())).rejects.toMatchObject({
    code: 'BINDING_INVALID',
  });
  expect(resolveCallReference).not.toHaveBeenCalled();
  await expect(
    collect(adapter, {
      ...input(),
      sessionId: binding.native.sessionId as GenerateOptions['sessionId'],
    }),
  ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
  expect(resolveCallReference).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
  lifetime.abort();
});

it('does not sign or send history when the scoped Skill catalog cannot be verified', async () => {
  const request = vi.fn();
  const resolveCallReference = vi.fn();
  vi.stubGlobal('fetch', request);
  const options = {
    ...input(),
    sessionId: modelBinding().native.sessionId as GenerateOptions['sessionId'],
    purpose: 'compaction' as const,
  };
  const outage = new Error('暂时无法核对技能授权，请稍后继续对话。');
  const prepareSkillHistory = vi.fn().mockRejectedValue(outage);
  const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
    provider: options.provider,
    model: options.model,
    prepareSkillHistory,
    resolveCallReference,
  });

  await expect(collect(adapter, options)).rejects.toBe(outage);
  expect(prepareSkillHistory).toHaveBeenCalledExactlyOnceWith(
    options,
    options.signal,
  );
  expect(resolveCallReference).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.each([0, 1])(
  'records the Host verdict for %i readable materials before the first native frame',
  async (count) => {
    const options = {
      ...input(),
      sessionId: modelBinding().native
        .sessionId as GenerateOptions['sessionId'],
    };
    const disclosure = {
      materialHistory: [
        { kind: 'link', url: 'https://allricevm.bplabs.xyz/r/source' },
      ].slice(0, count),
      liveLoginIds: count ? ['00000000-0000-4000-8000-000000000001'] : [],
    };
    const recordMaterialDisclosure = vi.fn();
    const recordPersonalMemory = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n',
            {
              headers: {
                [MODEL_MATERIAL_DISCLOSURE_HEADER]: Buffer.from(
                  JSON.stringify(disclosure),
                ).toString('base64url'),
              },
            },
          ),
      ),
    );
    const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
      provider: options.provider,
      model: options.model,
      async prepareTeamModelRequest(request) {
        return { request, recordPersonalMemory };
      },
      async resolveCallReference() {
        return {
          reference: 'a'.repeat(43),
          recordMaterialDisclosure,
          release() {},
        };
      },
    });
    for await (const chunk of adapter.stream(options)) {
      expect(chunk).toBeDefined();
      expect(recordMaterialDisclosure).toHaveBeenCalledExactlyOnceWith(
        disclosure,
      );
      expect(recordPersonalMemory).toHaveBeenCalledExactlyOnceWith(
        undefined,
        options.messages,
        disclosure.materialHistory,
      );
    }
  },
);

it('sends request-only feedback after BrandMedia, Team and Skill projection', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(
        chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n',
      ),
    );
  vi.stubGlobal('fetch', transport);
  const resolveCallReference = vi.fn(async () => 'a'.repeat(43));
  const observeSkillLoadContext = vi.fn();
  const correction = {
    role: 'user',
    content: [
      { type: 'text', text: 'Use a capability available in this turn.' },
    ],
  } as const;
  const completeRequest = vi.fn((request: GenerateOptions) => ({
    ...request,
    messages: [...request.messages, correction],
  }));
  const options = {
    ...input(),
    sessionId: modelBinding().native.sessionId as GenerateOptions['sessionId'],
  };
  const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
    provider: options.provider,
    model: options.model,
    async prepareTeamModelRequest(request) {
      return {
        request,
        finalize: () => ({ grantEpoch: 'fixture-team-epoch' }),
        completeRequest,
      };
    },
    async prepareAccountModelHistory(request) {
      return { request: { ...request, system: 'Final BrandMedia prompt.' } };
    },
    async prepareSkillHistory(request) {
      return { request: { ...request, messages: [] }, fence: 'fixture-fence' };
    },
    observeSkillLoadContext,
    resolveCallReference,
  });
  expect(await collect(adapter, options)).toEqual(chunks);
  expect(resolveCallReference).toHaveBeenCalledWith(
    expect.objectContaining({
      teamGrantEpoch: 'fixture-team-epoch',
      skillHistoryFence: 'fixture-fence',
    }),
    expect.any(AbortSignal),
  );
  expect(completeRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ messages: [] }),
    ['fixture-team-epoch', undefined, undefined, 'fixture-fence'],
  );
  expect(JSON.parse(transport.mock.calls[0]![1]!.body as string)).toMatchObject(
    {
      system: 'Final BrandMedia prompt.',
      messages: [correction],
    },
  );
  expect(observeSkillLoadContext).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      system: 'Final BrandMedia prompt.',
      messages: [],
    }),
    options.signal,
  );
});

it('reads retained model context with current image capability without exposing an old route', async () => {
  const modelInfo = {
    provider: 'host-gateway',
    id: 'fixture-model',
    name: 'Current',
    inputModalities: ['text'] as const,
  };
  const resolveCallReference = vi.fn(async () => '');
  const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
    provider: modelInfo.provider,
    model: modelInfo.id,
    modelInfo,
    historicalModels: [
      {
        ...modelInfo,
        id: 'previous-model',
        inputModalities: ['text', 'image'],
        context: { contextWindow: 200000 },
      },
    ],
    resolveCallReference,
  });
  await expect(adapter.listModels(modelInfo.provider)).resolves.toEqual([
    modelInfo,
  ]);
  await expect(
    adapter.resolveModel(modelInfo.provider, 'previous-model'),
  ).resolves.toMatchObject({
    id: 'previous-model',
    inputModalities: ['text'],
    context: { contextWindow: 200000 },
  });
  await expect(
    collect(adapter, {
      ...input(),
      model: 'previous-model',
      sessionId: modelBinding().native
        .sessionId as GenerateOptions['sessionId'],
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
  expect(resolveCallReference).not.toHaveBeenCalled();
});

it('registers history-only provider metadata without a routable model', async () => {
  const modelInfo = {
    provider: 'openai',
    id: 'gpt-6.2-sol',
    name: 'Fixture history',
    context: { contextWindow: 1_050_000 },
  };
  const context = new Context();
  await context.plugin(Llm).await();
  const resolveCallReference = vi.fn(async () => '');
  const adapter = new GatewayLlmAdapter(endpoint, 'synthetic', {
    provider: modelInfo.provider,
    model: modelInfo.id,
    modelInfo,
    models: [],
    historicalModels: [modelInfo],
    resolveCallReference,
  });
  const remove = context.llm.registerAdapter([modelInfo.provider], adapter);
  try {
    await expect(context.llm.listModels(modelInfo.provider)).resolves.toEqual(
      [],
    );
    await expect(
      context.llm.resolveModelInfo(modelInfo.provider, modelInfo.id),
    ).resolves.toMatchObject(modelInfo);
    await expect(
      collect(adapter, {
        ...input(),
        provider: modelInfo.provider,
        model: modelInfo.id,
        sessionId: modelBinding().native
          .sessionId as GenerateOptions['sessionId'],
      }),
    ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
    expect(resolveCallReference).not.toHaveBeenCalled();
  } finally {
    remove();
    await context.fiber.dispose();
  }
});

it('binds the one-use reference to its exact adapter response recipient', async () => {
  const controller = new AbortController();
  const binding = modelBinding();
  const refs = createNativeModelCallReferences(
    { assertCall: async () => {} },
    controller.signal,
  );
  const recipient = 'a'.repeat(43);
  const reference = await refs.issue(binding, controller.signal, recipient);
  const headers = {
    [MODEL_CALL_REFERENCE_HEADER]: reference,
    'x-allrice-model-call-recipient': recipient,
  };
  await expect(
    refs.resolveCall(
      { ...headers, 'x-allrice-model-call-recipient': 'b'.repeat(43) },
      binding.vm,
      controller.signal,
    ),
  ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  await expect(
    refs.resolveCall(headers, binding.vm, controller.signal),
  ).resolves.toEqual(binding);
  await expect(
    refs.resolveCall(headers, binding.vm, controller.signal),
  ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
});
it('releases the reference lifetime on redemption, cancellation and denied issuance', async () => {
  const host = new AbortController();
  const call = new AbortController();
  const binding = modelBinding();
  const assertCall = vi.fn(async () => {});
  const refs = createNativeModelCallReferences({ assertCall }, host.signal);
  const read = (reference: string) =>
    refs.resolveCall(
      { [MODEL_CALL_REFERENCE_HEADER]: reference },
      binding.vm,
      host.signal,
    );
  const hostListeners = () => getEventListeners(host.signal, 'abort').length;
  const callListeners = () => getEventListeners(call.signal, 'abort').length;
  const initial = [hostListeners(), callListeners()];
  const first = await refs.issue(binding, call.signal);
  expect([hostListeners(), callListeners()]).toEqual(initial.map((n) => n + 1));
  await expect(read(first)).resolves.toEqual(binding);
  expect([hostListeners(), callListeners()]).toEqual(initial);
  const canceled = await refs.issue(binding, call.signal);
  call.abort(false);
  await expect(read(canceled)).rejects.toMatchObject({
    code: 'AUTHORIZATION_DENIED',
  });
  expect([hostListeners(), callListeners()]).toEqual(initial);
  const denied = Error('fixture refused the binding');
  assertCall.mockRejectedValueOnce(denied);
  await expect(refs.issue(binding, new AbortController().signal)).rejects.toBe(
    denied,
  );
  expect(hostListeners()).toBe(initial[0]);
});
