import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type {
  DEntryAccountHostLeaseBusy,
  readPlatformModelSettings,
} from '@allrice/database';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import { createDshGatewayProvider } from '@allrice/model-gateway';
import LocalCredentials from '@deepseek-ai/dsh-credentials-local';
import Llm, {
  createAssistantMessage,
  createToolResultMessage,
  ReasoningEffortId,
  type ReplayEnvelope,
} from '@deepseek-ai/dsh-llm';
import {
  AttachmentId,
  ImageVariantId,
  type ImageAttachmentRef,
  type ImageRequestTarget,
} from '@deepseek-ai/dsh-attachment';
import {
  closeServer,
  deferred,
  FixtureAdmission,
  freshCall,
  gatewayFixture,
  listen,
  modelBinding,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import {
  responseFixtureTools,
  responsesFixture,
} from '../../../../packages/model-gateway/src/revision.fixture.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProductionCodexRuntime } from './production-codex-runtime.js';
import type { BusinessTransaction } from './production-dentry-business.js';
import type { ReadModelRouteSnapshot } from './model-authorization/codex-subscription.js';
import { createProductionModelRouting } from './production-model-routing.js';
import {
  awaitAccountAuthorityRead,
  openAccountStreamAuthority,
} from '../d-entry/account-stream-authority.js';

const state = vi.hoisted(() => ({
  settings: vi.fn<typeof readPlatformModelSettings>(),
  database: {},
  statementTimeout: vi.fn(async () => []),
  cancelSlotRead: vi.fn(),
  subscribe: vi.fn(),
  subscription:
    vi.fn<
      (
        _query: TemplateStringsArray,
        connectionId: string,
      ) => Promise<{ slot: 1 | 2; revision: string }[]>
    >(),
  home: '',
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  DEntryAccountHostLeaseBusy: (
    await importOriginal<{
      DEntryAccountHostLeaseBusy: typeof DEntryAccountHostLeaseBusy;
    }>()
  ).DEntryAccountHostLeaseBusy,
  getDatabase: () => state.database,
  withDatabaseShortRead: async (
    signal: AbortSignal,
    query: (tx: typeof state.subscription) => Promise<unknown>,
    database: unknown,
  ) => {
    expect(database).toBe(state.database);
    const cancel = () => state.cancelSlotRead(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await state.statementTimeout();
      signal.throwIfAborted();
      const result = await query(state.subscription);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  },
  readPlatformModelSettings: state.settings,
  subscribeDEntryScopedChanges: state.subscribe,
}));
vi.mock('../codex-subscription-home.js', () => ({
  codexSubscriptionHome: () => state.home,
}));
const controller = () => new AbortController();

it('does not report a failed model catalog lookup as unjoined cleanup on a zero-VM Host', async () => {
  const host = await createProductionCodexRuntime(
    controller().signal,
    'test-owner',
  );
  const failure = Error('synthetic catalog lookup failed');
  const entered = deferred(),
    release = deferred();
  const lookup = vi
    .spyOn(Llm.prototype, 'resolveModelInfo')
    .mockRejectedValue(failure)
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw failure;
    });
  try {
    const lookupResult = expect(
      host.readCatalogModelMetadata(controller().signal),
    ).rejects.toBe(failure);
    await entered.promise;
    const close = host.close(),
      settled = vi.fn();
    void close.then(settled, settled);
    await new Promise<void>((done) => setImmediate(done));
    expect(settled).not.toHaveBeenCalled();
    release.resolve();
    await lookupResult;
    await expect(close).resolves.toBeUndefined();
    await expect(
      host.confirmTransportStopped('test-owner', controller().signal),
    ).resolves.toEqual(expect.any(String));
  } finally {
    release.resolve();
    lookup.mockRestore();
    await host.close().catch(() => {});
  }
});

beforeEach(async () => {
  state.home = await mkdtemp(join(tmpdir(), 'allrice-codex-host-fixture-'));
  state.subscription
    .mockReset()
    .mockResolvedValue([{ slot: 1, revision: '1' }]);
  state.settings.mockReset().mockResolvedValue({
    revision: 1,
    configuration: {
      connectionId: '52000000-0000-4000-8000-000000000001',
      workModel: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      timeoutMs: 300_000,
      imageModel: 'auto',
      imagesEnabled: false,
    },
    updatedAt: '2026-11-26T00:00:00.000Z',
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(state.home, { recursive: true, force: true });
});

async function saveSyntheticGrant(
  expires = 4102444800000,
  access = 'fixture-access',
) {
  await writeFile(
    join(state.home, '.credentials.yaml'),
    [
      'version: 1',
      'refs: {}',
      'records:',
      '  llm-pi-ai/openai-codex:',
      '    kind: grant',
      '    payload:',
      '      type: oauth',
      `      access: ${access}`,
      '      refresh: fixture-refresh',
      `      expires: ${expires}`,
    ].join('\n'),
    { mode: 0o600 },
  );
}

it('routes the same root from Codex Sol to official Sol High and back using distinct credentials and call receipts', async () => {
  const access = [
    'fixture',
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'fixture-account',
        },
      }),
    ).toString('base64url'),
    'fixture-signature',
  ].join('.');
  await saveSyntheticGrant(4102444800000, access);
  const api = ACCOUNT_OPENAI_SOL_HIGH;
  const base = modelBinding();
  const { personId, organizationId } = base.vm;
  vi.stubEnv('ALLRICE_OPENAI_API_KEY', 'synthetic-official-api');
  vi.stubEnv('ALLRICE_DSH_MODEL_PROVIDER', 'openai-codex');
  vi.stubEnv('ALLRICE_DSH_MODEL_REVOCATIONS_FILE', undefined);
  const config = {
    routes: [
      {
        id: 'official-sol',
        provider: api.provider,
        model: api.model,
        protocol: 'responses',
        search: true,
      },
    ],
    rules: [],
  };
  const signal = controller().signal;
  const denyConfig = async (candidate: object) => {
    vi.stubEnv('ALLRICE_DSH_MODEL_ROUTES', JSON.stringify(candidate));
    await expect(
      createProductionModelRouting(signal, 'invalid-route', vi.fn(), {
        accountHost: true,
      }),
    ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
  };
  await denyConfig({
    ...config,
    openAiSolHigh: [{ organizationId: 'synthetic-official-api', personId }],
  });
  await denyConfig({
    ...config,
    rules: [{ personId, organizationId, route: 'official-sol', scope: 'root' }],
  });
  vi.stubEnv('ALLRICE_DSH_MODEL_PROVIDER', 'openai');
  await denyConfig(config);
  vi.stubEnv('ALLRICE_DSH_MODEL_PROVIDER', 'openai-codex');
  vi.stubEnv('ALLRICE_DSH_MODEL_ROUTES', JSON.stringify(config));
  const routing = await createProductionModelRouting(
    signal,
    'dual-sol-fixture',
    async () => {
      throw Error('Unexpected fixture image read');
    },
    { accountHost: true, accountCodexSearch: true },
  );
  const codexEfforts: string[] = [];
  const codex = await responsesFixture({
    codex: true,
    onRequestBody(body, encoding) {
      const payload = JSON.parse(
        (encoding === 'zstd' ? zstdDecompressSync(body) : body).toString(),
      );
      codexEfforts.push(payload.reasoning?.effort);
      if (codexEfforts.length <= 2)
        expect(responseFixtureTools(payload)).toMatchObject([
          { type: 'function', name: 'lookup' },
          { type: 'function', name: 'web_search' },
        ]);
    },
  });
  const openai = await responsesFixture({
    onRequestBody(bytes) {
      const payload = JSON.parse(bytes.toString());
      expect(payload).toMatchObject({
        model: api.model,
        reasoning: { effort: 'high' },
      });
      expect(responseFixtureTools(payload)).toMatchObject([
        { type: 'function', name: 'lookup' },
        { type: 'web_search' },
      ]);
    },
  });
  const upstream = {
    'https://chatgpt.com/backend-api/codex/responses': {
      url: codex.url,
      token: access,
    },
    'https://api.openai.com/v1/responses': {
      url: openai.url,
      token: 'synthetic-official-api',
    },
  };
  const requests: string[] = [];
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const target = upstream[href as keyof typeof upstream];
    if (target && input instanceof Request) {
      expect(input.headers.get('authorization')).toBe('Bearer ' + target.token);
      requests.push(href);
      return fetch(target.url, {
        ...init,
        method: input.method,
        headers: input.headers,
        signal: input.signal,
      });
    }
    if (new URL(href).hostname !== '127.0.0.1')
      throw Error('Non-loopback destination');
    return fetch(input, init);
  });
  const fallback = {
    ...base,
    provider: routing.fallback.route.provider,
    model: routing.fallback.route.model,
    native: { ...base.native, attemptKind: 'assistant' as const },
    accountModelSelection: routing.accountModelSelection!,
  };
  const official = freshCall({
    ...fallback,
    provider: api.provider,
    accountModelSelection: {
      connectionId: api.connectionId,
      reasoningEffort: api.reasoningEffort,
    },
  });
  const bindings = [
    fallback,
    official,
    freshCall(fallback),
    freshCall({
      ...fallback,
      native: { ...fallback.native, attemptKind: 'compaction' },
    }),
    freshCall({
      ...fallback,
      native: { ...fallback.native, attemptKind: 'session-title' },
    }),
  ];
  const gateway = await gatewayFixture({
    provider: routing.provider,
    nextBinding: (index) => bindings[index]!,
    authority: {
      async assertCall(call, active) {
        await routing.assertCurrent(call, active);
      },
      async authorizeUsage() {
        throw Error('Unexpected usage query');
      },
      async confirmOwnerStopped() {
        throw Error('Unexpected fixture recovery');
      },
    },
  });
  try {
    expect(routing.readAccountSearchSlot).toBeTypeOf('function');
    expect(routing.rootRoute(base.vm)).toMatchObject({
      provider: 'openai-codex',
      model: api.model,
    });
    expect(
      routing.matches({ ...official, accountModelSelection: undefined }),
    ).toBe(false);
    const catalog = await routing.guestCatalog(base.vm, signal);
    expect(catalog?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: api.provider, model: api.model }),
      ]),
    );
    const foreign = {
      ...base.vm,
      organizationId: '00000000-0000-4000-8000-000000000099',
      personId: 'unlisted-person',
    };
    expect(routing.offersOpenAiSolHigh(foreign)).toBe(true);
    const foreignCatalog = await routing.guestCatalog(foreign, signal);
    expect(foreignCatalog?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: api.provider, model: api.model }),
      ]),
    );
    expect(routing.matches({ ...official, vm: foreign })).toBe(true);
    expect(
      routing.matches({
        ...official,
        native: { ...official.native, parentSessionId: 'parent' },
      }),
    ).toBe(false);
    expect(
      routing.matches({
        ...official,
        accountModelSelection: fallback.accountModelSelection,
      }),
    ).toBe(false);
    for (let i = 0; i < bindings.length; i++) {
      const input = gateway.input();
      const attemptKind = bindings[i]!.native.attemptKind;
      const chunks = await gateway.collect({
        ...input,
        ...(attemptKind !== 'assistant' && { purpose: attemptKind }),
        reasoningEffort: ReasoningEffortId('high'),
        tools: [
          ...(input.tools ?? []),
          {
            name: 'web_search',
            description: 'Search via the account Host.',
            parameters: { type: 'object', properties: {} },
          },
        ],
      });
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'stop' },
      });
    }
    const [codexUrl, officialUrl] = Object.keys(upstream);
    expect(requests).toEqual([
      codexUrl,
      officialUrl,
      codexUrl,
      codexUrl,
      codexUrl,
    ]);
    expect(codexEfforts).toEqual(['high', 'high', 'high', 'low']);
    expect(
      [...gateway.store.rows.values()].map((receipt) => [
        gateway.store.calls.get(receipt.callId)?.binding.provider,
        gateway.store.calls.get(receipt.callId)?.binding.model,
        receipt.usage.totalTokens,
      ]),
    ).toEqual([
      ['openai-codex', api.model, 15],
      ['openai', api.model, 15],
      ['openai-codex', api.model, 15],
      ['openai-codex', api.model, 15],
      ['openai-codex', api.model, 15],
    ]);
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', 'new-synthetic-key');
    expect(routing.offersOpenAiSolHigh(base.vm)).toBe(false);
    expect(routing.offersOpenAiSolHigh(foreign)).toBe(false);
    expect(routing.matches(official)).toBe(false);
    expect(routing.matches({ ...official, vm: foreign })).toBe(false);
    expect(routing.matches(fallback)).toBe(true);
    const withdrawn = await routing.guestCatalog(base.vm, signal);
    expect(
      withdrawn?.models.some(({ provider }) => provider === api.provider),
    ).toBe(false);
    expect(withdrawn?.historicalModels).toContainEqual(
      expect.objectContaining({
        provider: api.provider,
        id: api.model,
        context: { contextWindow: 1_050_000 },
      }),
    );
  } finally {
    await gateway.close();
    await Promise.all([routing.close(), codex.close(), openai.close()]);
  }
});

it('pins the platform selection to the current Host and reads newer settings for the next Host', async () => {
  await saveSyntheticGrant();
  const external = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', external);
  const host = await createProductionCodexRuntime(
    controller().signal,
    'test-owner',
  );
  try {
    expect(host.route).toMatchObject({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      transport: 'sse',
    });
    await expect(
      host.llm.prepareCall(
        { provider: host.route.provider, model: host.route.model },
        controller().signal,
      ),
    ).resolves.toMatchObject({
      config: {
        provider: host.route.provider,
        model: host.route.model,
        reasoningEffort: 'high',
      },
    });
    await expect(
      host.llm.prepareCall(
        { provider: host.route.provider, model: 'a-different-model' },
        controller().signal,
      ),
    ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
    await expect(
      host.readModelMetadata(controller().signal),
    ).resolves.toMatchObject({
      modelInfo: { name: 'GPT-6.2 Sol', reasoning: { defaultEffort: 'high' } },
      historicalModels: expect.arrayContaining([
        expect.objectContaining({
          id: 'gpt-6.1-sol',
          inputModalities: ['text', 'image'],
        }),
        expect.objectContaining({
          id: 'gpt-5.6-sol',
          inputModalities: ['text', 'image'],
        }),
      ]),
    });
    const current = await state.settings.mock.results[0]!.value;
    state.settings.mockResolvedValue({
      ...current,
      revision: 2,
      configuration: {
        ...current.configuration,
        workModel: 'gpt-6.1-sol',
        reasoningEffort: 'medium',
      },
    });
    const next = await createProductionCodexRuntime(
      controller().signal,
      'next-owner',
    );
    try {
      expect(host.route.model).toBe('gpt-6.2-sol');
      expect(next.route.model).toBe('gpt-6.1-sol');
      await expect(
        next.readModelMetadata(controller().signal),
      ).resolves.toMatchObject({
        modelInfo: { reasoning: { defaultEffort: 'medium' } },
      });
      expect(state.settings).toHaveBeenCalledTimes(2);
      expect(external).not.toHaveBeenCalled();
    } finally {
      await next.close();
    }
  } finally {
    try {
      await host.close();
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it('accepts only metered POST destinations and revokes an old owner after switching away and back', async () => {
  await saveSyntheticGrant();
  const host = await createProductionCodexRuntime(
    controller().signal,
    'test-owner',
  );
  try {
    const model = 'https://chatgpt.com/backend-api/codex/responses';
    expect(host.route.classify(model, { method: 'POST' })).toEqual({
      kind: 'model',
      protocol: 'openai-responses',
    });
    expect(
      host.route.classify(
        new Request('https://auth.openai.com/oauth/token', {
          method: 'POST',
        }),
      ),
    ).toEqual({ kind: 'auth-refresh', protocol: 'opaque' });
    expect(host.route.classify(model, { method: 'GET' })).toBeNull();
    expect(
      host.route.classify(
        'https://chatgpt.com/backend-api/codex/alpha/search',
        { method: 'POST' },
      ),
    ).toBeNull();
    expect(
      host.route.classify(model + '?different=1', { method: 'POST' }),
    ).toBeNull();
    expect(
      host.route.classify(model.replace('https:', 'http:'), { method: 'POST' }),
    ).toBeNull();
    const old = await host.assertCurrent();
    const slot = await host.readSearchSlot(controller().signal);
    expect(slot).toMatchObject({ slot: 1, model: 'gpt-6.2-sol', revoked: old });
    state.subscription.mockResolvedValue([{ slot: 2, revision: '3' }]);
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(old.aborted).toBe(true);
    expect(host.revoked.aborted).toBe(false);
    const current = await host.assertCurrent();
    expect(current).not.toBe(old);
    expect(current.aborted).toBe(false);
    await expect(slot.assertCurrent(controller().signal)).rejects.toMatchObject(
      {
        code: 'AUTHORIZATION_DENIED',
      },
    );
    state.subscription.mockRejectedValueOnce(Error('synthetic SQL failure'));
    await expect(host.assertCurrent()).rejects.toThrow('synthetic SQL failure');
    expect(current.aborted).toBe(true);
    const recovered = await host.assertCurrent();
    expect(recovered.aborted).toBe(false);
    expect(state.subscription.mock.lastCall?.[1]).toBe(
      '52000000-0000-4000-8000-000000000001',
    );
    // A revoked connection leaves no joined ready subscription even if a
    // credential grant still exists on disk.
    state.subscription.mockResolvedValueOnce([]);
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(recovered.aborted).toBe(true);
  } finally {
    await host.close();
  }
});

it('reuses the real Codex SSE connection across turns and replaces it when the subscription epoch changes', async () => {
  const access = [
    'fixture',
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'fixture-account',
        },
      }),
    ).toString('base64url'),
    'fixture-signature',
  ].join('.');
  await saveSyntheticGrant(undefined, access);
  const upstream = await responsesFixture({ codex: true });
  const sockets: Socket[] = [];
  upstream.server.keepAliveTimeout = 45_000;
  upstream.server.prependListener('request', (_request, response) =>
    response.setHeader('connection', 'keep-alive'),
  );
  upstream.server.on('connection', (socket) => sockets.push(socket));
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (
      input instanceof Request &&
      input.url === 'https://chatgpt.com/backend-api/codex/responses'
    )
      return nativeFetch(upstream.url, {
        ...init,
        method: input.method,
        headers: input.headers,
        signal: init?.signal ?? input.signal,
      });
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== '127.0.0.1')
      throw Error('unexpected upstream in Codex socket fixture');
    return nativeFetch(input, init);
  });
  const host = await createProductionCodexRuntime(
    controller().signal,
    'codex-socket-fixture',
  );
  const gateway = await gatewayFixture({
    binding: {
      ...modelBinding(),
      provider: host.route.provider,
      model: host.route.model,
    },
    provider: createDshGatewayProvider(
      host.llm,
      host.route,
      host.transport.fetchOwned,
      host.transport.beforeDispatch,
      host.scopeStream,
      host.transport.confirmClosed,
    ),
  });
  const turn = async () => {
    expect((await gateway.collect()).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
  };
  try {
    await turn();
    await delay(5_050);
    await turn();
    expect(sockets).toHaveLength(1);

    state.subscription.mockResolvedValue([{ slot: 2, revision: '2' }]);
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await expect.poll(() => sockets[0]?.destroyed).toBe(true);
    await turn();
    expect(sockets).toHaveLength(2);
    expect(upstream.requests).toHaveLength(3);
    expect([...gateway.store.rows.values()]).toEqual(
      Array.from({ length: 3 }, () =>
        expect.objectContaining({ outcome: 'closed', terminal: 'completed' }),
      ),
    );
  } finally {
    const closed = await Promise.allSettled([gateway.close(), host.close()]);
    await upstream.close();
    expect(closed.map(({ status }) => status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
  }
}, 15_000);

it('keeps native replay within one Codex grant and preserves tool pairs across grant and slot changes', async () => {
  const syntheticAccess = (account: string, refreshedAt = 0) =>
    'fixture.' +
    Buffer.from(
      JSON.stringify({
        sub: 'user:' + account,
        iat: refreshedAt,
        'https://api.openai.com/auth': { chatgpt_account_id: account },
      }),
    ).toString('base64url') +
    '.fixture-signature';
  await saveSyntheticGrant(undefined, syntheticAccess('slot-one'));
  const requests: {
    account: string | undefined;
    input: { type: string; id?: string; call_id?: string; content?: unknown }[];
  }[] = [];
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const bytes = Buffer.concat(parts);
    const body = JSON.parse(
      (request.headers['content-encoding'] === 'zstd'
        ? zstdDecompressSync(bytes)
        : bytes
      ).toString('utf8'),
    );
    requests.push({
      account: String(request.headers['chatgpt-account-id']),
      input: body.input,
    });
    const reasoning = {
      type: 'reasoning',
      id: 'rs_slot_one',
      summary: [{ type: 'summary_text', text: 'fixture reasoning' }],
      encrypted_content: 'synthetic-credential-scoped-replay',
    };
    const message = {
      type: 'message',
      id: 'msg_durable_answer',
      role: 'assistant',
      content: [
        { type: 'output_text', text: 'durable answer', annotations: [] },
      ],
    };
    const tool = {
      type: 'function_call',
      id: 'fc_durable_tool',
      call_id: 'call_durable_tool',
      name: 'lookup',
      arguments: '{"q":"rice"}',
    };
    const output =
      requests.length === 1 ? [reasoning, message, tool] : [message];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, value: object) => {
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
      );
    };
    event('response.created', {
      response: { id: 'resp_fixture', status: 'in_progress' },
    });
    for (const [output_index, item] of output.entries()) {
      event('response.output_item.added', { output_index, item });
      event('response.output_item.done', { output_index, item });
    }
    event('response.done', {
      response: {
        id: 'resp_fixture',
        status: 'completed',
        output,
        usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
      },
    });
    response.end();
  });
  const url = await listen(server);
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    input instanceof Request &&
    input.url === 'https://chatgpt.com/backend-api/codex/responses'
      ? nativeFetch(url, {
          ...init,
          method: input.method,
          headers: input.headers,
        })
      : nativeFetch(input, init),
  );
  const host = await createProductionCodexRuntime(
    controller().signal,
    'codex-replay-fixture',
  );
  const gateway = await gatewayFixture({
    binding: {
      ...modelBinding(),
      provider: host.route.provider,
      model: host.route.model,
    },
    provider: createDshGatewayProvider(
      host.llm,
      host.route,
      host.transport.fetchOwned,
      host.transport.beforeDispatch,
      host.scopeStream,
      host.transport.confirmClosed,
    ),
  });
  const reads = vi.spyOn(LocalCredentials.prototype, 'readRecord');
  try {
    const prompt = gateway.input();
    const initial = await gateway.collect(prompt);
    const finish = initial.at(-1);
    expect(finish).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
    });
    const history = createAssistantMessage({
      content: initial.flatMap((chunk) =>
        chunk.type === 'block-end' ? [chunk.block] : [],
      ),
      source: {
        provider: host.route.provider,
        model: host.route.model,
        replayState: finish?.type === 'finish' ? finish.replayState : undefined,
      },
    });
    const call = history.content.find((block) => block.type === 'tool-call');
    if (!call) throw Error('Native tool call missing');
    const input = {
      ...prompt,
      messages: [
        ...prompt.messages,
        history,
        createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: 'rice result' }],
          isError: false,
        }),
      ],
    };
    const replay = async (options = input) => {
      const chunks = await gateway.collect(options);
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'stop' },
      });
      return requests.at(-1)!;
    };
    function expectNeutral(request: (typeof requests)[number]) {
      expect(
        request.input.some(
          ({ type, id }) => type === 'reasoning' || id === 'msg_durable_answer',
        ),
      ).toBe(false);
      const toolCall = request.input.find(
        ({ type }) => type === 'function_call',
      );
      expect(toolCall?.call_id).toBeTruthy();
      expect(request.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_output',
          call_id: toolCall?.call_id,
          output: 'rice result',
        }),
      );
      expect(request.input).toContainEqual(
        expect.objectContaining({
          type: 'message',
          content: [expect.objectContaining({ text: 'durable answer' })],
        }),
      );
    }
    const wrapped = history.source.replayState as ReplayEnvelope;
    expect(wrapped.response).toMatchObject({ kind: 'allrice-codex-replay-v1' });
    const legacy = createAssistantMessage({
      content: history.content,
      source: {
        provider: history.source.provider,
        model: history.source.model,
        replayState: {
          ...wrapped,
          response: (wrapped.response as { native: unknown }).native,
        },
      },
    });
    expectNeutral(
      await replay({
        ...input,
        messages: [...prompt.messages, legacy, input.messages.at(-1)!],
      }),
    );
    const same = await replay();
    expect(same.input).toContainEqual(
      expect.objectContaining({ type: 'reasoning', id: 'rs_slot_one' }),
    );
    const [key] = reads.mock.calls[0]!;
    const replaceGrant = async (access: string) => {
      const store = reads.mock.contexts.at(-1) as LocalCredentials;
      await saveSyntheticGrant(undefined, access);
      await vi.waitFor(async () =>
        expect(await store.readRecord(key)).toMatchObject({
          kind: 'grant',
          payload: { access },
        }),
      );
    };
    await replaceGrant(syntheticAccess('slot-one', 1));
    expect((await replay()).input).toContainEqual(
      expect.objectContaining({ type: 'reasoning', id: 'rs_slot_one' }),
    );
    for (const { account, ...selection } of [
      { account: 'reauthorized', slot: 1 as const, revision: '1' },
      { account: 'slot-one', slot: 1 as const, revision: '2' },
      { account: 'slot-two', slot: 2 as const, revision: '3' },
    ]) {
      await replaceGrant(syntheticAccess(account));
      state.subscription.mockResolvedValue([selection]);
      if (selection.revision !== '1')
        await expect(host.assertCurrent()).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
      const changed = await replay();
      expect(changed.account).toBe(account);
      expectNeutral(changed);
    }
    expect(requests).toHaveLength(7);
    expect([...gateway.store.rows.values()]).toEqual(
      Array.from({ length: 7 }, () =>
        expect.objectContaining({
          outcome: 'closed',
          terminal: 'completed',
          usage: expect.objectContaining({ totalTokens: 15 }),
        }),
      ),
    );
  } finally {
    reads.mockRestore();
    await Promise.all([gateway.close(), host.close(), closeServer(server)]);
  }
});

it('reads the subscription in the caller snapshot after reading the live credential', async () => {
  await saveSyntheticGrant();
  const signal = controller().signal;
  const host = await createProductionCodexRuntime(signal, 'test-owner');
  try {
    const generation = await host.assertCurrent(signal);
    const describe = vi.spyOn(LocalCredentials.prototype, 'describeRecord');
    state.statementTimeout.mockClear();
    state.subscription.mockClear();
    const observe: ReadModelRouteSnapshot = async (active, read) => {
      expect(describe).toHaveBeenCalled();
      return read(state.subscription as unknown as BusinessTransaction, active);
    };
    try {
      await expect(host.observeCurrent(signal, observe)).resolves.toBe(
        generation,
      );
      expect(state.statementTimeout).not.toHaveBeenCalled();
      expect(state.subscription).toHaveBeenCalledOnce();

      const refused = Error('Account login revoked');
      await expect(
        host.observeCurrent(signal, async () => {
          throw refused;
        }),
      ).rejects.toBe(refused);
      expect(generation.aborted).toBe(false);
      state.subscription.mockResolvedValue([]);
      await expect(host.observeCurrent(signal, observe)).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      expect(generation.aborted).toBe(true);
    } finally {
      describe.mockRestore();
    }
  } finally {
    await host.close();
  }
});

it('does not enable the route without a grant from the managed store', async () => {
  state.subscription.mockResolvedValue([]);
  const host = await createProductionCodexRuntime(
    controller().signal,
    'test-owner',
  );
  try {
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    state.subscription.mockResolvedValue([{ slot: 1, revision: '1' }]);
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await saveSyntheticGrant();
    expect((await host.assertCurrent()).aborted).toBe(false);
  } finally {
    await host.close();
  }
});

it('revokes a missing grant before querying the subscription', async () => {
  await saveSyntheticGrant();
  const host = await createProductionCodexRuntime(controller().signal, 'turns');
  const describe = LocalCredentials.prototype.describeRecord;
  const lookup = vi.spyOn(LocalCredentials.prototype, 'describeRecord');
  try {
    const route = await host.assertCurrent();
    lookup.mockImplementationOnce(async function (this: LocalCredentials, key) {
      await this.deleteRecord(key);
      return describe.call(this, key);
    });
    state.subscription.mockClear().mockRejectedValueOnce(
      Object.assign(Error('fixture subscription read failed'), {
        code: 'ECONNRESET',
      }),
    );
    await expect(host.assertCurrent()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(state.subscription).not.toHaveBeenCalled();
    expect(route.aborted).toBe(true);
  } finally {
    lookup.mockRestore();
    await host.close();
  }
});

it.each(['ECONNRESET', '57014'])(
  'delivers successive tool turns when the settled model call loses a subscription read (%s)',
  async (code) => {
    const access = [
      'fixture',
      Buffer.from(
        JSON.stringify({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'fixture-account',
          },
        }),
      ).toString('base64url'),
      'fixture-signature',
    ].join('.');
    await saveSyntheticGrant(4102444800000, access);
    const toolOutputs: string[][] = [];
    const upstream = await responsesFixture({
      codex: true,
      tools: (callNumber) => callNumber < 3,
      onRequestBody(body, encoding) {
        const { input } = JSON.parse(
          (encoding === 'zstd' ? zstdDecompressSync(body) : body).toString(),
        ) as { input: { type: string; call_id: string }[] };
        toolOutputs.push(
          input
            .filter(({ type }) => type === 'function_call_output')
            .map(({ call_id }) => call_id),
        );
      },
    });
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      input instanceof Request &&
      input.url === 'https://chatgpt.com/backend-api/codex/responses'
        ? nativeFetch(upstream.url, {
            ...init,
            method: input.method,
            headers: input.headers,
            signal: input.signal,
          })
        : nativeFetch(input, init),
    );
    const host = await createProductionCodexRuntime(
      controller().signal,
      'turns',
    );
    const route = await host.assertCurrent();
    const call = modelBinding();
    const assertCall = (_binding: typeof call, signal: AbortSignal) =>
      awaitAccountAuthorityRead(signal, async () => {
        await host.assertCurrent(signal);
      });
    state.subscribe.mockImplementation(async () => ({
      close() {},
      async throughCommit(signal: AbortSignal) {
        signal.throwIfAborted();
      },
    }));
    const admission = new FixtureAdmission();
    const finish = admission.finish.bind(admission);
    const failure = vi.fn(async () => {
      throw Object.assign(Error('fixture subscription read failed'), { code });
    });
    const renewing = deferred();
    const renew = deferred();
    vi.spyOn(admission, 'finish').mockImplementation(async (permit) => {
      await finish(permit);
      if (admission.finished.length === 2)
        state.subscription
          .mockImplementationOnce(failure)
          .mockImplementationOnce(async () => {
            renewing.resolve();
            await renew.promise;
            return [{ slot: 1, revision: '1' }];
          });
    });
    const warn = vi.spyOn(console, 'warn');
    const gateway = await gatewayFixture({
      binding: { ...call, ...host.route },
      admission,
      provider: createDshGatewayProvider(
        host.llm,
        host.route,
        host.transport.fetchOwned,
        host.transport.beforeDispatch,
      ),
      authority: {
        assertCall,
        openDelivery(binding) {
          return {
            signal: route,
            async close() {},
            async deliverTerminal(active, write) {
              const proof = await openAccountStreamAuthority(
                {
                  organizationId: call.vm.organizationId,
                  workspaceId: 'workspace-fixture',
                  personId: call.vm.personId,
                  employeeInstanceId: call.employeeInstanceId,
                  employeeVersionId: call.employeeRelease,
                  employeeRevision: 1,
                  threadId: call.allriceThreadRef,
                },
                call.context.sessionId,
                active,
                (signal) => assertCall(binding, signal),
                undefined,
                { modelDelivery: true },
              );
              try {
                await proof.deliver((guard) => write(guard, proof.signal));
              } finally {
                await proof.close();
              }
            },
          };
        },
        async authorizeUsage() {
          throw Error('unexpected usage request');
        },
        async confirmOwnerStopped() {
          throw Error('unexpected reconciliation request');
        },
      },
    });
    const reader = controller();
    try {
      const input = gateway.input(
        AbortSignal.any([reader.signal, AbortSignal.timeout(6_000)]),
      );
      for (const [index, result] of [
        '记忆工具已记录。',
        '搜索工具已返回。',
      ].entries()) {
        const received: Awaited<ReturnType<typeof gateway.collect>> = [];
        const stream = (async () => {
          for await (const frame of gateway.adapter.stream(input))
            received.push(frame);
        })();
        void stream.catch(() => {});
        if (index === 1) {
          await Promise.race([
            renewing.promise,
            stream.then(() => {
              throw Error('tool turn ended without a fresh subscription read');
            }),
          ]);
          expect(received.some(({ type }) => type === 'finish')).toBe(false);
          expect(upstream.requests).toHaveLength(2);
          expect(gateway.store.rows.size).toBe(2);
          expect(route.aborted).toBe(false);
          renew.resolve();
        }
        await stream;
        const terminal = received.at(-1);
        expect(terminal).toMatchObject({
          type: 'finish',
          reason: { kind: 'tool-calls' },
        });
        expect(received.filter(({ type }) => type === 'finish')).toHaveLength(
          1,
        );
        const tool = received.find(
          (frame) =>
            frame.type === 'block-end' && frame.block.type === 'tool-call',
        );
        if (tool?.type !== 'block-end' || tool.block.type !== 'tool-call')
          throw Error('missing tool call');
        input.messages.push(
          createAssistantMessage({
            content: [tool.block],
            source: { provider: host.route.provider, model: host.route.model },
          }),
          createToolResultMessage({
            callId: tool.block.id,
            content: [{ type: 'text', text: result }],
            isError: false,
          }),
        );
      }
      expect((await gateway.collect(input)).at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'stop' },
      });
      expect(toolOutputs).toEqual([
        [],
        ['call-fixture-1'],
        ['call-fixture-1', 'call-fixture-2'],
      ]);
      expect(failure).toHaveBeenCalledOnce();
      expect(await host.assertCurrent()).toBe(route);
      expect(upstream.requests).toHaveLength(3);
      expect(admission.finished).toHaveLength(3);
      expect([...gateway.store.rows.values()]).toEqual(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({
            outcome: 'closed',
            httpStatus: 200,
            terminal: 'completed',
          }),
        ),
      );
      expect(
        warn.mock.calls.filter(
          ([message]) =>
            message === '[model-gateway] request checkpoint failed',
        ),
      ).toEqual([]);
    } finally {
      reader.abort();
      renew.resolve();
      warn.mockRestore();
      state.subscribe.mockReset();
      await Promise.all([gateway.close(), upstream.close(), host.close()]);
    }
  },
  15_000,
);

it('proves both transports stopped while a timed database read is still settling', async () => {
  await saveSyntheticGrant();
  const host = await createProductionCodexRuntime(
    controller().signal,
    'slot-query-fixture',
  );
  const entered = deferred();
  const held = deferred<{ slot: 1; revision: string }[]>();
  state.statementTimeout.mockClear();
  state.subscription.mockImplementationOnce(() => {
    entered.resolve();
    return held.promise;
  });
  const reading = host.assertCurrent();
  try {
    await entered.promise;
    const closing = host.close();
    const proof = await host.confirmTransportStopped(
      'slot-query-fixture',
      AbortSignal.timeout(1500),
    );
    expect(proof).toContain('undici-owner-stopped:slot-query-fixture:auth:');
    expect(state.statementTimeout).toHaveBeenCalledOnce();
    expect(state.cancelSlotRead).toHaveBeenCalledOnce();
    held.resolve([{ slot: 1, revision: '1' }]);
    await expect(reading).rejects.toMatchObject({ code: 'ADMISSION_CLOSED' });
    await closing;
  } finally {
    held.resolve([{ slot: 1, revision: '1' }]);
    await Promise.allSettled([reading, host.close()]);
  }
});

it('refreshes an expired managed Codex grant and meters an image-capable SSE request through the production runtime', async () => {
  await saveSyntheticGrant(0);
  const nativeFetch = globalThis.fetch;
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const data = Buffer.from(png, 'base64');
  const image = {
    attachmentId: AttachmentId('fixture-image'),
    mediaType: 'image/png' as const,
    width: 1,
    height: 1,
    bytes: data.length,
  };
  let outboundImage = false;
  const sse = await responsesFixture({
    codex: true,
    onRequestBody(body, contentEncoding) {
      // The rc.2 Codex SSE provider compresses the actual model request on
      // Node versions supporting zstd. Inspect the received wire bytes.
      expect([undefined, 'zstd']).toContain(contentEncoding);
      const payload = JSON.parse(
        (contentEncoding === 'zstd' ? zstdDecompressSync(body) : body).toString(
          'utf8',
        ),
      );
      expect(payload).toMatchObject({
        model: 'gpt-6.2-sol',
        reasoning: { effort: 'high' },
      });
      outboundImage = payload.input.some(
        (item: { content?: { type?: string; image_url?: string }[] }) =>
          Array.isArray(item.content) &&
          item.content.some(
            (part) =>
              part.type === 'input_image' &&
              part.image_url === 'data:image/png;base64,' + png,
          ),
      );
    },
  });
  const access = [
    'fixture',
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'fixture-account',
        },
      }),
    ).toString('base64url'),
    'fixture-signature',
  ].join('.');
  let refreshes = 0;
  const refresh = createServer(async (request, response) => {
    for await (const part of request) void part;
    refreshes++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        access_token: access,
        refresh_token: 'fixture-rotated-refresh',
        expires_in: 3600,
      }),
    );
  });
  const oauth = await listen(refresh);
  const used: string[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (!(input instanceof Request)) return nativeFetch(input, init);
    const target = {
      'https://auth.openai.com/oauth/token': oauth,
      'https://chatgpt.com/backend-api/codex/responses': sse.url,
    }[input.url];
    if (!target) return nativeFetch(input, init);
    used.push(input.url);
    const wire = {
      ...init,
      method: input.method,
      headers: input.headers,
      signal: input.signal,
    };
    return nativeFetch(target, wire);
  });
  const selected = modelBinding();
  const readImage = vi.fn(
    async (
      binding: typeof selected,
      ref: ImageAttachmentRef,
      target: ImageRequestTarget | null,
      signal: AbortSignal,
    ) => {
      expect(binding.vm).toEqual(selected.vm);
      expect(binding.native.sessionId).toBe(selected.native.sessionId);
      expect(ref).toEqual(image);
      expect(target).toMatchObject({ width: 1, height: 1 });
      expect(signal.aborted).toBe(false);
      return {
        ...image,
        variantId: ImageVariantId('fixture-variant'),
        attachment: image,
        data,
        depth: 'uchar' as const,
        space: 'srgb' as const,
        hasAlpha: false,
      };
    },
  );
  const host = await createProductionCodexRuntime(
    controller().signal,
    'fixture-production-codex',
    readImage,
  );
  const gateway = await gatewayFixture({
    binding: {
      ...selected,
      provider: host.route.provider,
      model: host.route.model,
    },
    provider: createDshGatewayProvider(
      host.llm,
      host.route,
      host.transport.fetchOwned,
      host.transport.beforeDispatch,
      host.scopeStream,
    ),
  });
  try {
    const chunks = await gateway.collect({
      ...gateway.input(),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Synthetic picture' },
            { type: 'image', attachment: image },
          ],
        },
      ],
    });
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    expect(readImage).toHaveBeenCalledOnce();
    expect(used).toContain('https://chatgpt.com/backend-api/codex/responses');
    expect(outboundImage).toBe(true);
    const attempts = [...gateway.store.rows.values()];
    expect(attempts).toMatchObject([
      { kind: 'auth-refresh', httpStatus: 200, outcome: 'closed' },
      {
        kind: 'model',
        httpStatus: 200,
        outcome: 'closed',
        usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 4 },
      },
    ]);
    expect(used).toEqual([
      'https://auth.openai.com/oauth/token',
      'https://chatgpt.com/backend-api/codex/responses',
    ]);
    expect(refreshes).toBe(1);
    expect(
      await readFile(join(state.home, '.credentials.yaml'), 'utf8'),
    ).toContain('fixture-rotated-refresh');
    expect(sse.active).toBe(0);
  } finally {
    await Promise.all([gateway.close(), closeServer(refresh), sse.close()]);
    await host.close();
    vi.unstubAllGlobals();
  }
});

it('joins OAuth rotation before closing its pool when a Codex route is withdrawn, retaining the grant for its peer', async () => {
  await saveSyntheticGrant(0);
  const refreshing = deferred();
  const completeRefresh = deferred();
  const access = [
    'fixture',
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'fixture-account',
        },
      }),
    ).toString('base64url'),
    'fixture-signature',
  ].join('.');
  let refreshCount = 0;
  const refresh = createServer(async (request, response) => {
    for await (const part of request) void part;
    refreshCount++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.flushHeaders();
    refreshing.resolve();
    await completeRefresh.promise;
    response.end(
      JSON.stringify({
        access_token: access,
        refresh_token: 'fixture-rotated-refresh',
        expires_in: 3600,
      }),
    );
  });
  const oauth = await listen(refresh);
  const upstream = await responsesFixture({ codex: true });
  const signal = controller().signal;
  const first = await createProductionCodexRuntime(signal, 'codex-first');
  const peer = await createProductionCodexRuntime(
    signal,
    'codex-peer',
    undefined,
    'gpt-6.1-sol',
  );
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (!(input instanceof Request)) return nativeFetch(input, init);
    const target = {
      'https://auth.openai.com/oauth/token': oauth,
      'https://chatgpt.com/backend-api/codex/responses': upstream.url,
    }[input.url];
    if (!target) {
      if (new URL(input.url).hostname !== '127.0.0.1')
        throw Error('non-local fixture');
      return nativeFetch(input, init);
    }
    return nativeFetch(target, {
      ...init,
      method: input.method,
      headers: input.headers,
      signal: input.signal,
    });
  });
  const start = (host: typeof first) =>
    gatewayFixture({
      binding: {
        ...modelBinding(),
        provider: host.route.provider,
        model: host.route.model,
      },
      provider: createDshGatewayProvider(
        host.llm,
        host.route,
        host.transport.fetchOwned,
        host.transport.beforeDispatch,
        host.scopeStream,
        host.transport.confirmClosed,
      ),
    });
  const a = await start(first);
  const b = await start(peer);
  const request = a.collect().catch(() => null);
  try {
    await refreshing.promise;
    let joined = false;
    const retirement = first.close().then(() => (joined = true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first.revoked.aborted).toBe(true);
    expect(peer.revoked.aborted).toBe(false);
    expect(joined).toBe(false);
    completeRefresh.resolve();
    await retirement;
    await request;
    expect(
      [...a.store.rows.values()].map(({ kind, outcome }) => [kind, outcome]),
    ).toEqual([['auth-refresh', 'closed']]);
    expect(
      await readFile(join(state.home, '.credentials.yaml'), 'utf8'),
    ).toContain('fixture-rotated-refresh');
    expect((await b.collect()).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    expect(refreshCount).toBe(1);
  } finally {
    completeRefresh.resolve();
    await Promise.all([a.close(), b.close(), first.close(), peer.close()]);
    await Promise.all([closeServer(refresh), upstream.close()]);
  }
}, 15_000);

it('refuses to register retired Codex IDs as new scoped routes', async () => {
  await expect(
    createProductionCodexRuntime(
      controller().signal,
      'old-route',
      undefined,
      'gpt-5.4',
    ),
  ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
});

it.each([
  'stream',
  'stream-renewal-before-fix',
  'stream-renewal',
  'memory',
  'memory-slow-first-proof-before-fix',
  'memory-slow-first-proof',
  'memory-delayed-delivery',
  'memory-renewal-under-first-write-lock',
  'memory-logout',
  'memory-logout-settled',
  'memory-logout-notify-delayed',
] as const)(
  'keeps account delivery fenced through preparation and authorization renewal for real Codex %s',
  async (kind) => {
    const marker = 'synthetic account memory index';
    const held = deferred();
    const releaseResponse = deferred();
    const accountWrite = deferred();
    const releaseAccountWrite = deferred();
    const gateJoined = deferred();
    const renewing = deferred();
    const releaseRenewal = deferred();
    const pendingDelivery = deferred();
    const wireRolledBack = deferred();
    const releaseRollback = deferred();
    const retryWire = kind === 'memory-renewal-under-first-write-lock';
    const oldRenewal = kind === 'stream-renewal-before-fix';
    const oldFirstProof = kind === 'memory-slow-first-proof-before-fix';
    const legacy = oldRenewal || oldFirstProof;
    const delayedDelivery = kind === 'memory-delayed-delivery';
    const slowRenewal =
      kind === 'stream-renewal' || oldRenewal || delayedDelivery;
    const memory = kind !== 'stream' && (!slowRenewal || delayedDelivery);
    const delayedNotice = kind === 'memory-logout-notify-delayed';
    const revokes =
      kind === 'memory-logout' ||
      kind === 'memory-logout-settled' ||
      delayedNotice;
    let change: (() => void) | undefined;
    let revoked = false;
    let wireGrants = 0;
    const access = [
      'fixture',
      Buffer.from(
        JSON.stringify({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'fixture-account',
          },
        }),
      ).toString('base64url'),
      'fixture-signature',
    ].join('.');
    await saveSyntheticGrant(4102444800000, access);
    const sse = await responsesFixture({
      codex: true,
      onRequestBody(body, encoding) {
        const text = (
          encoding === 'zstd' ? zstdDecompressSync(body) : body
        ).toString();
        expect(JSON.parse(text)).toMatchObject({ model: 'gpt-6.2-sol' });
        expect(text.includes(marker)).toBe(memory);
        // Both direct and context-gated dispatch observe authority before SSE.
        expect(verify).toHaveBeenCalled();
      },
      ...((revokes || slowRenewal) && {
        async beforeSse() {
          held.resolve();
          await releaseResponse.promise;
        },
      }),
    });
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (
        input instanceof Request &&
        input.url === 'https://chatgpt.com/backend-api/codex/responses'
      )
        return original(sse.url, {
          ...init,
          method: input.method,
          headers: input.headers,
          signal: input.signal,
        });
      return original(input, init);
    });
    const host = await createProductionCodexRuntime(
      controller().signal,
      'account-proof-fixture',
    );
    const preparing = deferred();
    const completePreparation = deferred();
    let inPreparation = false;
    const prepareCall: typeof host.llm.prepareCall = async (config, signal) => {
      inPreparation = true;
      preparing.resolve();
      await completePreparation.promise;
      inPreparation = false;
      return host.llm.prepareCall(config, signal);
    };
    const stopped = controller();
    let deliveryLifetime: AbortSignal | undefined;
    let observed: ReturnType<typeof openAccountStreamAuthority> | undefined;
    let canDispatch: (() => boolean) | undefined;
    let checks = 0;
    const verify = vi.fn(async (signal: AbortSignal) => {
      // A follow read cannot finish while this retained Host's proof read is
      // held. The real 950 ms delivery deadline used to abort before intent.
      if (inPreparation) await completePreparation.promise;
      checks++;
      if ((slowRenewal || retryWire) && checks === 2) {
        renewing.resolve();
        await releaseRenewal.promise;
      }
      if ((kind === 'memory-slow-first-proof' || oldFirstProof) && checks === 1)
        await delay(1_050, undefined, { signal });
      signal.throwIfAborted();
      if (revoked) throw Error('D_ENTRY_AUTHORITY_DISCONNECTED');
    });
    const call = modelBinding();
    state.subscribe.mockImplementationOnce(
      async (_identity, _login, _signal, notified: () => void) => {
        change = notified;
        return {
          close() {},
          async throughCommit(active: AbortSignal) {
            active.throwIfAborted();
          },
        };
      },
    );
    const gateway = await gatewayFixture({
      binding: {
        ...call,
        native: { ...call.native, attemptKind: 'assistant' },
        provider: host.route.provider,
        model: host.route.model,
      },
      provider: createDshGatewayProvider(
        { prepareCall },
        host.route,
        host.transport.fetchOwned,
        host.transport.beforeDispatch,
        host.scopeStream,
      ),
      authority: {
        openDelivery(_binding, lifetime) {
          deliveryLifetime = lifetime;
          return {
            signal: stopped.signal,
            canDispatch() {
              return canDispatch?.() ?? false;
            },
            ...(!legacy && {
              async deliver(
                active: AbortSignal,
                write: (guard: () => void) => Promise<void>,
              ) {
                const lease = await observed;
                if (!lease) throw Error('missing account delivery proof');
                // Frame delivery itself waits for renewal before it can write.
                if (slowRenewal && !lease.canDispatch())
                  pendingDelivery.resolve();
                // Only forward the guard; the lease also reports a wait flag.
                await lease.deliver((guard) => write(guard), active);
              },
            }),
            async close() {
              const lease = await observed?.catch(() => undefined);
              await lease?.close();
            },
          };
        },
        async assertDeliveryObserved(_binding, signal) {
          observed ??= openAccountStreamAuthority(
            {
              organizationId: call.vm.organizationId,
              workspaceId: call.context.workspaceId!,
              personId: call.vm.personId,
              employeeInstanceId: call.employeeInstanceId,
              employeeVersionId: call.employeeRelease,
              employeeRevision: 1,
              threadId: call.allriceThreadRef,
            },
            call.context.sessionId,
            deliveryLifetime!,
            verify,
            (error) => stopped.abort(error),
            legacy ? undefined : { modelDelivery: true },
          );
          const lease = await observed;
          if (slowRenewal && !lease.canDispatch()) pendingDelivery.resolve();
          while (lease.pending()) await lease.pending();
          signal.throwIfAborted();
          lease.assertCurrent();
          canDispatch = lease.canDispatch;
        },
        async assertCall(_binding, signal) {
          signal.throwIfAborted();
          if (revoked && delayedNotice) throw Error('D_ENTRY_AUTHORITY_CLOSED');
        },
        async withAccountModelDispatch(
          _binding,
          _signal,
          _authority,
          _effort,
          dispatch,
        ) {
          wireGrants++;
          if (retryWire && wireGrants === 1) {
            accountWrite.resolve();
            await releaseAccountWrite.promise;
          }
          try {
            await dispatch();
          } catch (error) {
            if (retryWire && wireGrants === 1) {
              wireRolledBack.resolve();
              await releaseRollback.promise;
            }
            throw error;
          }
          if (revokes) {
            accountWrite.resolve();
            await releaseAccountWrite.promise;
          }
        },
        async authorizeUsage() {
          throw Error('unexpected usage request');
        },
        async confirmOwnerStopped() {
          throw Error('unexpected reconciliation request');
        },
      },
      ...(memory && {
        readTrustedContext: async () => marker,
        async withTrustedContext(_binding, _signal, _authority, dispatch) {
          await dispatch(marker);
          gateJoined.resolve();
        },
      }),
    });
    const countWrites: (() => number)[] = [];
    gateway.server.prependListener('request', (_request, response) => {
      const write = vi.spyOn(response, 'write');
      countWrites.push(() => write.mock.calls.length);
    });
    const output = gateway.adapter.stream({
      ...gateway.input(),
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '请记录我的合成验收偏好。' }],
        },
      ],
    });
    const received: Awaited<ReturnType<typeof gateway.collect>> = [];
    const stream = (async () => {
      for await (const frame of output) received.push(frame);
      return received;
    })();
    try {
      await preparing.promise;
      expect(gateway.store.calls.size).toBe(1);
      expect(gateway.store.rows.size).toBe(0);
      await delay(1_050);
      completePreparation.resolve();
      if (retryWire) {
        await Promise.race([
          Promise.all([accountWrite.promise, renewing.promise]),
          stream.then(() => {
            throw Error('The stream ended before the first grant could renew');
          }),
        ]);
        await delay(425);
        releaseAccountWrite.resolve();
        await Promise.race([
          wireRolledBack.promise,
          stream.then(() => {
            throw Error('The stream ended before the first grant rolled back');
          }),
        ]);
        expect(sse.requests).toHaveLength(0);
        releaseRenewal.resolve();
        await observed;
        expect(wireGrants).toBe(1);
        releaseRollback.resolve();
      }
      if (slowRenewal) {
        await Promise.race([
          Promise.all([held.promise, renewing.promise]),
          stream.then(() => {
            throw Error('The stream ended before renewal');
          }),
        ]);
        await delay(delayedDelivery ? 3_250 : 425);
        if (legacy) {
          expect(stopped.signal.reason).toMatchObject({
            message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
          });
          releaseRenewal.resolve();
          expect(await stream).not.toContainEqual(
            expect.objectContaining({ type: 'text-delta' }),
          );
          expect([...gateway.store.rows.values()]).toMatchObject([
            { kind: 'model', dispatchObserved: true, outcome: 'canceled' },
          ]);
          return;
        }
        releaseResponse.resolve();
        await Promise.race([
          pendingDelivery.promise,
          stream.then(() => {
            throw Error('The stream ended while delivery was fenced');
          }),
        ]);
        expect(countWrites.map((count) => count())).toEqual([0]);
        expect(stopped.signal.aborted).toBe(false);
        releaseRenewal.resolve();
      }
      if (revokes) {
        await Promise.race([
          Promise.all([held.promise, accountWrite.promise]),
          stream.then(() => {
            throw Error('The stream ended before the first write');
          }),
        ]);
        if (kind !== 'memory-logout') {
          releaseAccountWrite.resolve();
          await gateJoined.promise;
        }
        revoked = true;
        if (delayedNotice) releaseResponse.resolve();
        else {
          expect(change).toBeTypeOf('function');
          change!();
        }
        await sse.whenClosed(1);
        releaseAccountWrite.resolve();
        expect(await stream).not.toContainEqual(
          expect.objectContaining({ type: 'text-delta' }),
        );
        expect([...gateway.store.rows.values()]).toMatchObject([
          {
            kind: 'model',
            dispatchObserved: true,
            httpStatus: delayedNotice ? 200 : null,
          },
        ]);
        return;
      }
      const chunks = await stream;
      if (oldFirstProof) {
        expect(stopped.signal.reason).toMatchObject({
          message: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
        });
        expect(chunks).not.toContainEqual(
          expect.objectContaining({ type: 'text-delta' }),
        );
        expect(sse.requests).toHaveLength(0);
        expect([...gateway.store.rows.values()]).toMatchObject([
          { kind: 'model', dispatchObserved: false, outcome: 'canceled' },
        ]);
        return;
      }
      expect(chunks).toContainEqual(
        expect.objectContaining({ type: 'text-delta' }),
      );
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'stop' },
      });
      expect(sse.requests).toHaveLength(1);
      expect(wireGrants).toBe(retryWire ? 2 : 1);
      expect([...gateway.store.rows.values()]).toMatchObject([
        {
          kind: 'model',
          protocol: 'openai-responses',
          outcome: 'closed',
          httpStatus: 200,
        },
      ]);
      expect(verify).toHaveBeenCalled();
    } finally {
      completePreparation.resolve();
      releaseAccountWrite.resolve();
      releaseRenewal.resolve();
      releaseRollback.resolve();
      releaseResponse.resolve();
      await Promise.allSettled([stream, gateway.close()]);
      await Promise.all([sse.close(), host.close()]);
      vi.unstubAllGlobals();
    }
  },
  15_000,
);
