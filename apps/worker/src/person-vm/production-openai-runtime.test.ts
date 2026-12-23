import { createServer } from 'node:http';
import { channel } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import {
  createAssistantMessage,
  createToolResultMessage,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import {
  createDshGatewayProvider,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import {
  closeServer,
  deferred,
  gatewayFixture,
  listen,
  modelBinding,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { responseFixtureTools } from '../../../../packages/model-gateway/src/revision.fixture.js';
import { createProductionOpenAiRuntime } from './production-openai-runtime.js';

const key = 'synthetic-api-fixture';
const apiKey = 'sk-synthetic-api-fixture';
const sol = ACCOUNT_OPENAI_SOL_HIGH.model;
const model = 'gpt-4.1-mini';
const exactUrl = 'https://api.openai.com/v1/responses';
const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.stubEnv('ALLRICE_OPENAI_API_KEY', key);
  vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', model);
  vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', model);
});
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

async function fixture(
  attemptKind: ModelCallBinding['native']['attemptKind'] = 'assistant',
  mode?: 'hold-sse' | 'hold-empty' | 'max-output-tokens',
) {
  const requests: Array<{
    authorization?: string;
    body: Record<string, unknown>;
  }> = [];
  const opened = deferred<void>(),
    closed = deferred<void>(),
    releaseEmpty = deferred<void>();
  const sse = createServer((request, response) => {
    void (async () => {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(Buffer.from(chunk));
      requests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(body).toString('utf8')),
      });
      response.once('close', () => closed.resolve());
      if (mode === 'hold-empty') {
        response.writeHead(205, { 'transfer-encoding': 'chunked' });
        response.flushHeaders();
        await releaseEmpty.promise;
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, fields: object) =>
        response.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
        );
      const web = {
        type: 'web_search_call',
        id: 'ws-synthetic',
        status: 'completed',
        action: {
          type: 'search',
          sources: [{ url: 'https://uncited.example/' }],
        },
      };
      const answer = {
        id: 'msg-synthetic',
        type: 'message',
        role: 'assistant',
      };
      const annotation = {
        type: 'url_citation',
        url: 'https://weather.example/',
        start_index: 0,
        end_index: 2,
        title: 'Weather fixture',
      };
      event('response.created', {
        response: { id: 'res-synthetic', status: 'in_progress' },
      });
      event('response.output_item.added', {
        output_index: 0,
        item: { ...web, status: 'in_progress' },
      });
      event('response.output_item.done', { output_index: 0, item: web });
      event('response.output_item.added', {
        output_index: 1,
        item: { ...answer, content: [] },
      });
      event('response.output_text.delta', {
        output_index: 1,
        content_index: 0,
        delta: '🙂天气。',
      });
      event('response.output_text.annotation.added', {
        output_index: 1,
        item_id: answer.id,
        content_index: 0,
        annotation_index: 0,
        annotation,
      });
      opened.resolve();
      if (mode === 'hold-sse') return;
      const item = {
        ...answer,
        content: [
          { type: 'output_text', text: '🙂天气。', annotations: [annotation] },
        ],
      };
      event('response.output_item.done', { output_index: 1, item });
      const truncated = mode === 'max-output-tokens';
      event(truncated ? 'response.incomplete' : 'response.completed', {
        response: {
          id: 'res-synthetic',
          status: truncated ? 'incomplete' : 'completed',
          ...(truncated && {
            incomplete_details: { reason: 'max_output_tokens' },
          }),
          output: [web, item],
          usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        },
      });
      response.end();
    })().catch((error) => response.destroy(error as Error));
  });
  const url = await listen(sse);
  cleanups.push(() => closeServer(sse));
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (input instanceof Request && input.url === exactUrl)
      return fetch(url + '/v1/responses', {
        ...init,
        method: input.method,
        headers: input.headers,
        signal: input.signal,
      });
    const href = input instanceof Request ? input.url : String(input);
    if (new URL(href).hostname !== '127.0.0.1')
      throw new Error('Unexpected non-fixture destination');
    return fetch(input, init);
  });
  const selected = process.env.ALLRICE_DSH_OPENAI_MODEL;
  const host = await createProductionOpenAiRuntime(
    new AbortController().signal,
    'openai-fixture',
    undefined,
    selected === 'gpt-6.2-sol'
      ? {
          provider: 'openai',
          model: selected,
          protocol: 'responses',
          search: true,
          accountSolHigh: true,
        }
      : undefined,
  );
  cleanups.push(() => host.close());
  const base = modelBinding();
  const official = selected === ACCOUNT_OPENAI_SOL_HIGH.model;
  const f = await gatewayFixture({
    binding: {
      ...base,
      provider: host.route.provider,
      model: host.route.model,
      native: { ...base.native, attemptKind },
      ...(official && {
        accountModelSelection: {
          connectionId: ACCOUNT_OPENAI_SOL_HIGH.connectionId,
          reasoningEffort: ACCOUNT_OPENAI_SOL_HIGH.reasoningEffort,
        },
      }),
    },
    provider: createDshGatewayProvider(
      host.llm,
      host.route,
      host.transport.fetchOwned,
      host.transport.beforeDispatch,
      host.scopeStream,
      undefined,
      async (signal) => (await host.readCatalogModelMetadata(signal)).modelInfo,
    ),
  });
  cleanups.push(() => f.close());
  return { f, host, requests, opened, closed, releaseEmpty };
}

it.each([
  [model, key],
  [sol, key],
  [sol, apiKey],
])(
  'uses the native public API adapter for %s with %s, meters the exact host call, and delivers citations',
  async (selected, credential) => {
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', credential);
    vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', selected);
    vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', selected);
    const { f, requests } = await fixture();
    const input = f.input();
    if (selected === ACCOUNT_OPENAI_SOL_HIGH.model)
      input.reasoningEffort = ReasoningEffortId('high');
    const chunks = await f.collect(input);
    expect(chunks).toEqual(
      expect.arrayContaining([
        {
          type: 'block-end',
          index: 0,
          block: {
            type: 'text',
            text: '🙂天气 [来源](https://weather.example/)。',
          },
        },
        expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }),
      ]),
    );
    expect(chunks.some((chunk) => chunk.type === 'tool-call-delta')).toBe(
      false,
    );
    expect(JSON.stringify(chunks)).not.toMatch(
      /uncited\.example|synthetic-api-fixture/,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.authorization).toBe('Bearer ' + credential);
    expect(requests[0]?.body).toMatchObject({
      model: selected,
      store: false,
      ...(selected === ACCOUNT_OPENAI_SOL_HIGH.model && {
        reasoning: { effort: 'high' },
      }),
    });
    expect(JSON.stringify(requests[0]?.body.input)).not.toContain(
      'configuration_update',
    );
    expect(responseFixtureTools(requests[0]!.body)).toMatchObject([
      { type: 'function', name: 'lookup' },
      { type: 'web_search' },
    ]);
    expect([...f.store.rows.values()]).toMatchObject([
      {
        kind: 'model',
        protocol: 'openai-responses',
        httpStatus: 200,
        outcome: 'closed',
        hostedWebSearchCallsObserved: 1,
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      },
    ]);
  },
);

it.each(['compaction', 'session-title'] as const)(
  'does not add hosted tools or citations to a %s attempt',
  async (purpose) => {
    const { f, requests } = await fixture(purpose);
    const chunks = await f.collect({ ...f.input(), purpose });
    expect(JSON.stringify(chunks)).not.toContain('weather.example');
    expect(responseFixtureTools(requests[0]!.body)).toMatchObject([
      { type: 'function', name: 'lookup' },
    ]);
    expect(responseFixtureTools(requests[0]!.body)).toHaveLength(1);
  },
);

it.each([
  ['compaction', key],
  ['session-title', key],
  ['compaction', apiKey],
  ['session-title', apiKey],
] as const)(
  'uses the admitted compaction effort and lowest title effort without hosted search on the official Sol %s route with %s',
  async (purpose, credential) => {
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', credential);
    vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', sol);
    const { f, requests } = await fixture(purpose);
    const input = f.input();
    await f.collect({
      ...input,
      purpose,
      reasoningEffort: ReasoningEffortId('high'),
      tools: [
        ...(input.tools ?? []),
        {
          name: 'web_search',
          description: 'Previous turn account search tool.',
          parameters: { type: 'object', properties: {} },
        },
      ],
    });
    expect(responseFixtureTools(requests[0]!.body)).toEqual([
      expect.objectContaining({ type: 'function', name: 'lookup' }),
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.reasoning).toMatchObject({
      effort: purpose === 'compaction' ? 'high' : 'low',
    });
    expect(JSON.stringify(requests[0]?.body.input)).not.toContain(
      'configuration_update',
    );
    expect([...f.store.rows.values()]).toMatchObject([
      { httpStatus: 200, usage: { totalTokens: 6 } },
    ]);
  },
);

it.each([64, 4096])(
  'keeps the low title effort and %i output token limit on truncation',
  async (maxTokens) => {
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', apiKey);
    vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', sol);
    const { f, requests } = await fixture('session-title', 'max-output-tokens');
    const chunks = await f.collect({
      ...f.input(),
      purpose: 'session-title',
      maxTokens,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      reasoning: { effort: 'low' },
      max_output_tokens: maxTokens,
    });
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'max-tokens' },
    });
    expect([...f.store.rows.values()]).toMatchObject([
      { terminal: 'incomplete', terminalReason: 'max_output_tokens' },
    ]);
  },
);

it.each([
  ['default assistant', 'assistant', undefined],
  ['explicit off', 'assistant', 'off'],
  ['compaction', 'compaction', 'off'],
  ['session-title', 'session-title', 'high'],
] as const)(
  'sends none for the %s call on an OpenAI API model that supports off',
  async (_label, kind, effort) => {
    const offModel = 'gpt-5.4';
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', apiKey);
    vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', offModel);
    vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', undefined);
    const { f, requests } = await fixture(kind);
    const input = f.input();
    if (effort) input.reasoningEffort = ReasoningEffortId(effort);
    if (kind !== 'assistant') input.purpose = kind;
    await f.collect(input);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      authorization: 'Bearer ' + apiKey,
      body: { model: offModel, reasoning: { effort: 'none' } },
    });
    expect(JSON.stringify(requests[0]?.body.input)).not.toContain(
      'configuration_update',
    );
  },
);

it('leaves native requests unmodified when the host has not approved search for this model', async () => {
  vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', undefined);
  const { f, requests } = await fixture();
  expect(JSON.stringify(await f.collect())).not.toContain('weather.example');
  expect(responseFixtureTools(requests[0]!.body)).toHaveLength(1);
});

it('joins the actual upstream body on VM revocation without delivering a pending citation', async () => {
  const { f, opened, closed } = await fixture('assistant', 'hold-sse');
  const headers = channel('undici:client:sendHeaders');
  let upstreamSocket: Socket | undefined;
  const capture = (value: unknown) => {
    const { request, socket } = value as {
      request: { path: string };
      socket: Socket;
    };
    if (request.path === '/v1/responses') upstreamSocket = socket;
  };
  headers.subscribe(capture);
  const finishAttempt = f.store.finishAttempt.bind(f.store);
  const finish = vi
    .spyOn(f.store, 'finishAttempt')
    .mockImplementation((receipt) => {
      expect(upstreamSocket?.closed).toBe(true);
      return finishAttempt(receipt);
    });
  try {
    const collecting = f.collect().catch((error: unknown) => error);
    await opened.promise;
    await f.gateway.revoke(f.binding.vm);
    await closed.promise;
    const result = await collecting;
    expect(JSON.stringify(result)).not.toContain('weather.example');
    expect([...f.store.rows.values()]).toMatchObject([{ outcome: 'canceled' }]);
    expect(f.admission.records.size).toBe(0);
  } finally {
    finish.mockRestore();
    headers.unsubscribe(capture);
  }
});

it('keeps an empty Web body in flight until the raw HTTP response completes', async () => {
  const { f, releaseEmpty } = await fixture('assistant', 'hold-empty');
  const headers = channel('undici:request:headers');
  const received = deferred<void>();
  const capture = (value: unknown) => {
    const { request, response } = value as {
      request: { path: string };
      response: { statusCode: number };
    };
    if (request.path === '/v1/responses' && response.statusCode === 205)
      received.resolve();
  };
  headers.subscribe(capture);
  const finish = vi.spyOn(f.store, 'finishAttempt');
  const collecting = f.collect().catch(() => undefined);
  try {
    await received.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finish).not.toHaveBeenCalled();
    expect(f.admission.records.size).toBe(1);
    releaseEmpty.resolve();
    await collecting;
    expect(finish).toHaveBeenCalledOnce();
    expect([...f.store.rows.values()]).toMatchObject([
      { httpStatus: 205, outcome: 'closed' },
    ]);
    expect(f.admission.records.size).toBe(0);
  } finally {
    releaseEmpty.resolve();
    headers.unsubscribe(capture);
    finish.mockRestore();
  }
});

it.each([
  [model, key],
  [sol, apiKey],
])(
  'uses neutral history and retains native function results on a second %s call',
  async (selected, credential) => {
    vi.stubEnv('ALLRICE_OPENAI_API_KEY', credential);
    vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', selected);
    vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', selected);
    const { f, requests } = await fixture();
    const callId = ToolCallId('call_fixture|fc_fixture');
    const input = f.input();
    if (selected === sol) input.reasoningEffort = ReasoningEffortId('high');
    await f.collect(input);
    await f.collect({
      ...input,
      messages: [
        ...input.messages,
        createAssistantMessage({
          content: [
            { type: 'reasoning', text: 'Fixture reasoning' },
            { type: 'text', text: 'Previous assistant answer.' },
            { type: 'tool-call', id: callId, name: 'lookup', arguments: '{}' },
          ],
          source: {
            provider: 'openai',
            model: selected,
            replayState: {
              response: {
                kind: 'pi-ai',
                version: 2,
                api: 'openai-responses',
                provider: 'openai',
                model: selected,
                stopReason: 'toolUse',
              },
              blocks: [
                {
                  type: 'reasoning',
                  thinkingSignature: JSON.stringify({
                    type: 'reasoning',
                    id: 'rs_synthetic',
                    summary: [],
                    encrypted_content: 'synthetic-wire-state',
                  }),
                },
                { type: 'text', textSignature: 'msg_previous' },
                { type: 'tool-call' },
              ],
            },
          },
        }),
        createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'Fixture result' }],
          isError: false,
        }),
      ],
    });
    expect(requests).toHaveLength(2);
    if (selected === sol)
      expect(requests[1]?.body.reasoning).toMatchObject({ effort: 'high' });
    expect(requests[1]?.body.input).toEqual(
      expect.arrayContaining([
        { role: 'assistant', content: 'Previous assistant answer.' },
        expect.objectContaining({ type: 'function_call', name: 'lookup' }),
        expect.objectContaining({
          type: 'function_call_output',
          output: 'Fixture result',
        }),
      ]),
    );
    expect(JSON.stringify(requests[1]?.body)).not.toMatch(
      /rs_synthetic|synthetic-wire-state|msg_previous|output_text|configuration_update/,
    );
  },
);

it('refuses another approved model or a missing host credential and revokes a changed key', async () => {
  const signal = new AbortController().signal;
  vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', 'other-model');
  await expect(
    createProductionOpenAiRuntime(signal, 'fixture'),
  ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
  vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', 'gpt-6.2-sol');
  vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', 'gpt-6.2-sol');
  await expect(
    createProductionOpenAiRuntime(signal, 'fixture'),
  ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
  vi.stubEnv('ALLRICE_DSH_OPENAI_MODEL', model);
  vi.stubEnv('ALLRICE_DSH_OPENAI_WEB_SEARCH_MODEL', model);
  vi.stubEnv('ALLRICE_OPENAI_API_KEY', undefined);
  await expect(
    createProductionOpenAiRuntime(signal, 'fixture'),
  ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  vi.stubEnv('ALLRICE_OPENAI_API_KEY', key);
  const host = await createProductionOpenAiRuntime(signal, 'fixture');
  cleanups.push(() => host.close());
  vi.stubEnv('ALLRICE_OPENAI_API_KEY', 'different-synthetic-key');
  await expect(host.assertCurrent(signal)).rejects.toMatchObject({
    code: 'AUTHORIZATION_DENIED',
  });
  expect(host.revoked.aborted).toBe(true);
});
