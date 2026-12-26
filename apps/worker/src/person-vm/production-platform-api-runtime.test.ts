import {
  createAssistantMessage,
  createUserMessage,
  ReasoningEffortId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import { expect, it, vi } from 'vitest';
import { modelBinding } from '../../../../packages/model-gateway/src/gateway.fixture.js';
import type * as database from '@allrice/database';
import type * as platformDatabase from '@allrice/database/platform-model-api';
import {
  readPlatformApiCredentials,
  readPlatformModelApiSettings,
} from '@allrice/database/platform-model-api';
import { createProductionPlatformApiRuntime } from './production-platform-api-runtime.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  withDatabaseShortRead: async (
    signal: AbortSignal,
    read: (tx: unknown, signal: AbortSignal) => Promise<unknown>,
  ) => read({}, signal),
}));
vi.mock('@allrice/database/platform-model-api', async (original) => ({
  ...(await original<typeof platformDatabase>()),
  readPlatformApiCredentials: vi.fn(),
  readPlatformModelApiSettings: vi.fn(),
}));

function messageEvents(id: string, model: string) {
  const frames = [
    {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Synthetic reply' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    frames
      .map(
        (frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
      )
      .join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

it('uses the saved key for the admitted native model, sends complete history on the second Anthropic call, and denies the old credential on rotation', async () => {
  const key = 'sk-ant-synthetic-model-api-key';
  const base = modelBinding();
  const binding = {
    ...base,
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    accountModelSelection: {
      connectionId: base.vm.personId,
      reasoningEffort: 'low',
      credentialRevision: 1,
    },
  };
  const models = [
    {
      id: binding.model,
      name: binding.model,
      reasoning: { efforts: [{ id: 'low', name: 'Low' }] },
    },
  ];
  const connection = {
    id: 'anthropic' as const,
    kind: 'builtin' as const,
    connectionId: base.vm.personId,
    mask: '••••-key',
    keyRevision: 1,
    revision: 1,
    modelIds: null,
    models,
  };
  vi.mocked(readPlatformModelApiSettings).mockResolvedValue({
    revision: 1,
    providers: [connection],
  });
  vi.mocked(readPlatformApiCredentials).mockResolvedValue([
    { ...connection, apiKey: key },
  ]);
  const bodies: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toMatch(
        /^https:\/\/api\.anthropic\.com\/v1\/messages(?:\?beta=true)?$/,
      );
      expect(request.headers.get('x-api-key')).toBe(key);
      bodies.push(await request.json());
      return messageEvents('msg_fixture_' + bodies.length, binding.model);
    },
  );
  const signal = new AbortController().signal;
  const runtime = await createProductionPlatformApiRuntime(
    signal,
    'platform-fixture',
    vi.fn(),
  );
  try {
    const provider = runtime.provider(binding);
    const first = createUserMessage({
      content: [{ type: 'text', text: 'First prompt' }],
      source: { kind: 'user' },
    });
    const system = 'Fixture production instructions.';
    const tools = [
      {
        name: 'lookup',
        description: 'Synthetic tool',
        parameters: { type: 'object' },
      },
    ];
    const execute = async (messages: GenerateOptions['messages']) => {
      const frames: StreamChunk[] = [];
      const stream = provider.stream(
        binding,
        {
          messages,
          system,
          tools,
          reasoningEffort: ReasoningEffortId('low'),
        },
        signal,
      );
      for await (const frame of stream) frames.push(frame);
      return frames;
    };
    const firstResult = await execute([first]);
    expect(firstResult.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    const last = firstResult.at(-1);
    const reply = createAssistantMessage({
      content: [{ type: 'text', text: 'Synthetic reply' }],
      source: {
        provider: binding.provider,
        model: binding.model,
        ...(last?.type === 'finish' && { replayState: last.replayState }),
      },
    });
    const second = createUserMessage({
      content: [{ type: 'text', text: 'Second prompt' }],
      source: { kind: 'user' },
    });
    expect((await execute([first, reply, second])).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty('thread');
    expect(bodies[1]).toMatchObject({
      messages: [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }],
      system: expect.anything(),
      tools: [expect.objectContaining({ name: 'lookup' })],
    });
    vi.mocked(readPlatformModelApiSettings).mockResolvedValue({
      revision: 2,
      providers: [{ ...connection, revision: 2, keyRevision: 2 }],
    });
    await expect(execute([first])).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(bodies).toHaveLength(2);
  } finally {
    await runtime.close();
    vi.unstubAllGlobals();
  }
});
