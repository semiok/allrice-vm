import { channel } from 'node:diagnostics_channel';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { deferred } from './gateway.fixture.ts';
import {
  classifyOpenAiResponses,
  prepareOpenAiResponsesRequest,
  projectOpenAiResponsesSse,
  OPENAI_RESPONSES_URL,
} from './openai-responses.ts';

function frame(event: Record<string, unknown>) {
  return Buffer.from(
    `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
  );
}
async function collect(projected: AsyncIterable<Uint8Array>) {
  const result: Uint8Array[] = [];
  for await (const chunk of projected) result.push(chunk);
  return result;
}

function project(chunks: Iterable<Uint8Array>, hostedSearch = false) {
  const source = chunks[Symbol.iterator]();
  const projected = projectOpenAiResponsesSse(
    async () => {
      const next = source.next();
      return next.done
        ? { done: true, value: undefined }
        : { done: false, value: next.value };
    },
    new AbortController().signal,
    hostedSearch,
  );
  return collect(projected);
}

const delta = (value: string, fields: Record<string, unknown> = {}) =>
  frame({
    type: 'response.function_call_arguments.delta',
    item_id: 'tool',
    output_index: 0,
    delta: value,
    ...fields,
  });

function events(data: Uint8Array[]) {
  return Buffer.concat(data)
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}
const citation = (url: string, start_index = 0, end_index = 1) => ({
  type: 'url_citation',
  url,
  start_index,
  end_index,
});
const annotation = (item_id: string, content_index: number, value: unknown) =>
  frame({
    type: 'response.output_text.annotation.added',
    item_id,
    content_index,
    annotation: value,
  });
const answer = (id: string, ...content: object[]) =>
  frame({
    type: 'response.output_item.done',
    item: { id, type: 'message', role: 'assistant', content },
  });
const text = (text: string, annotations: unknown[] = []) => ({
  type: 'output_text',
  text,
  annotations,
});
function parts(frame: Uint8Array) {
  const data = Buffer.from(frame)
    .toString('utf8')
    .split('\n')
    .find((line) => line.startsWith('data: '));
  return (
    JSON.parse(data!.slice(6)) as { item: { content: { text?: string }[] } }
  ).item.content.map((part) => part.text);
}

it('only classifies the exact OpenAI API Responses POST', () => {
  expect(
    classifyOpenAiResponses(
      new Request(OPENAI_RESPONSES_URL, { method: 'POST' }),
    ),
  ).toEqual({ kind: 'model', protocol: 'openai-responses' });
  for (const url of [
    OPENAI_RESPONSES_URL + '?',
    OPENAI_RESPONSES_URL + '?x=1',
    OPENAI_RESPONSES_URL + '#',
    OPENAI_RESPONSES_URL + '/',
    OPENAI_RESPONSES_URL.replace('https:', 'http:'),
    OPENAI_RESPONSES_URL.replace(
      'api.openai.com',
      'api.openai.com.example.test',
    ),
    OPENAI_RESPONSES_URL.replace('api.openai.com', 'other@api.openai.com'),
    'https://api.openai.com/v1/chat/completions',
    'https://auth.openai.com/oauth/token',
    'https://chatgpt.com/backend-api/codex/responses',
  ])
    expect(classifyOpenAiResponses(url, { method: 'POST' })).toBeNull();
  expect(
    classifyOpenAiResponses(OPENAI_RESPONSES_URL, { method: 'GET' }),
  ).toBeNull();
});

it('adds hosted search exactly once and preserves function tools, tool choice, and request controls', async () => {
  const tool = {
    type: 'function',
    name: 'lookup',
    parameters: { type: 'object' },
  };
  const payload = {
    model: 'fixture',
    stream: true,
    store: false,
    input: [],
    tools: [tool],
    tool_choice: { type: 'function', name: 'lookup' },
  };
  const request = new Request(OPENAI_RESPONSES_URL, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '10' },
    body: JSON.stringify(payload),
  });
  const result = await prepareOpenAiResponsesRequest(request, 'fixture', true);
  expect(result.redirect).toBe('manual');
  expect(result.headers.has('content-length')).toBe(false);
  expect(await result.json()).toEqual({
    ...payload,
    tools: [tool, { type: 'web_search' }],
  });
});

const configurationUpdate = (effort: string) => ({
  type: 'configuration_update',
  reasoning: { effort },
});
const userMessage = { role: 'user', content: 'Continue' };
const effortRequest = (
  input: unknown[],
  reasoning: unknown = { effort: 'medium', summary: 'auto' },
) =>
  new Request(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'fixture',
      stream: true,
      store: false,
      input,
      reasoning,
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', name: 'lookup' }],
    }),
  });
const prepareEffortRequest = (
  request: Request,
  expectedEffort?: string,
  deepSeek = false,
) =>
  prepareOpenAiResponsesRequest(
    request,
    'fixture',
    !deepSeek,
    deepSeek,
    !deepSeek,
    false,
    expectedEffort,
  );

it.each(['medium', 'high'])(
  'projects tool history and the authorized final effort from the %s baseline',
  async (baseline) => {
    const call = { type: 'function_call', call_id: 'c1', name: 'lookup' };
    const result = {
      type: 'function_call_output',
      call_id: 'c1',
      output: 'ok',
    };
    const request = effortRequest(
      [
        userMessage,
        configurationUpdate('low'),
        call,
        result,
        configurationUpdate('high'),
      ],
      { effort: baseline, summary: 'auto' },
    );
    expect(await (await prepareEffortRequest(request, 'high')).json()).toEqual({
      model: 'fixture',
      stream: true,
      store: false,
      input: [userMessage, call, result],
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', name: 'lookup' }, { type: 'web_search' }],
    });
  },
);

it.each([
  [
    'an unapproved final effort',
    [userMessage, configurationUpdate('max')],
    'medium',
  ],
  ['an unapproved baseline', [userMessage, configurationUpdate('high')], 'max'],
  [
    'an update without a final update',
    [configurationUpdate('high'), userMessage],
    'medium',
  ],
  ['an unapproved effort without updates', [userMessage], 'medium'],
  [
    'an extra update field',
    [{ ...configurationUpdate('high'), id: 'update' }],
    'medium',
  ],
  [
    'an extra reasoning field',
    [
      {
        type: 'configuration_update',
        reasoning: { effort: 'high', summary: 'auto' },
      },
    ],
    'medium',
  ],
  ['an empty effort', [configurationUpdate('')], 'medium'],
  ['an unknown effort', [configurationUpdate('other')], 'medium'],
  ['an absent reasoning object', [{ type: 'configuration_update' }], 'medium'],
  [
    'a reasoning array',
    [{ type: 'configuration_update', reasoning: ['high'] }],
    'medium',
  ],
  [
    'a non-string effort',
    [{ type: 'configuration_update', reasoning: { effort: 1 } }],
    'medium',
  ],
  [
    'a malformed earlier update',
    [configurationUpdate('other'), userMessage, configurationUpdate('high')],
    'medium',
  ],
] as const)('rejects %s before dispatch', async (_label, input, effort) => {
  await expect(
    prepareEffortRequest(effortRequest([...input], { effort }), 'high'),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_UPSTREAM' });
});

it('preserves a matching ordinary effort and rejects updates outside the authorized OpenAI path', async () => {
  const request = effortRequest([userMessage], {
    effort: 'high',
    summary: 'auto',
  });
  expect(
    await (await prepareEffortRequest(request, 'high')).json(),
  ).toMatchObject({
    input: [userMessage],
    reasoning: { effort: 'high', summary: 'auto' },
  });
  const withUpdate = () =>
    effortRequest([userMessage, configurationUpdate('high')]);
  await expect(prepareEffortRequest(withUpdate())).rejects.toMatchObject({
    code: 'UNSUPPORTED_UPSTREAM',
  });
  await expect(
    prepareEffortRequest(withUpdate(), 'high', true),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_UPSTREAM',
  });
  await expect(
    prepareEffortRequest(effortRequest([userMessage], {}), 'high'),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_UPSTREAM' });
});

it.each([
  ['the top-level effort', 'none', []],
  ['an update over the SDK baseline', 'medium', [configurationUpdate('none')]],
  [
    'an update over the authorized baseline',
    'none',
    [configurationUpdate('none')],
  ],
] as const)(
  'maps the authorized off effort in %s',
  async (_label, effort, updates) => {
    const request = effortRequest([userMessage, ...updates], { effort });
    expect(
      await (await prepareEffortRequest(request, 'off')).json(),
    ).toMatchObject({
      input: [userMessage],
      reasoning: { effort: 'none' },
    });
  },
);

it.each([
  ['a DSH effort name on the wire', 'off', []],
  ['a raised top-level effort', 'high', []],
  ['a raised final update', 'medium', [configurationUpdate('high')]],
  [
    'a raised baseline with a matching update',
    'high',
    [configurationUpdate('none')],
  ],
] as const)(
  'rejects %s on an authorized off request',
  async (_label, effort, updates) => {
    await expect(
      prepareEffortRequest(
        effortRequest([userMessage, ...updates], { effort }),
        'off',
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_UPSTREAM' });
  },
);

it.each([false, true])(
  'rejects raw provider session state and hosted history (search=%s)',
  async (search) => {
    for (const extra of [
      { previous_response_id: 'synthetic-response' },
      { conversation: 'synthetic-conversation' },
      { store: true },
      { input: [{ type: 'item_reference', id: 'synthetic-item' }] },
      { input: [{ type: 'additional_tools', tools: [] }] },
      {
        input: [
          {
            type: 'additional_tools',
            role: 'developer',
            tools: [{ type: 'web_search' }],
          },
        ],
      },
      {
        input: [
          {
            type: 'additional_tools',
            role: 'developer',
            tools: [{ type: 'function' }],
          },
        ],
      },
      {
        input: [
          {
            type: 'additional_tools',
            role: 'user',
            tools: [{ type: 'function', name: 'lookup' }],
          },
        ],
      },
      {
        input: [
          {
            role: 'user',
            content: [{ type: 'input_image', file_id: 'synthetic-file' }],
          },
        ],
      },
      {
        input: [
          { type: 'function_call_output', call_id: 'unpaired', output: 'x' },
        ],
      },
      { tools: [{ type: 'web_search' }] },
    ]) {
      const request = new Request(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'fixture',
          stream: true,
          store: false,
          input: [],
          ...extra,
        }),
      });
      await expect(
        prepareOpenAiResponsesRequest(request, 'fixture', search),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_UPSTREAM' });
    }
  },
);

it('keeps neutral function-result correlation without replaying upstream item IDs', async () => {
  const input = [
    {
      type: 'function_call',
      id: 'synthetic-item',
      call_id: 'paired',
      name: 'lookup',
      arguments: '{}',
    },
    { type: 'function_call_output', call_id: 'paired', output: 'fixture' },
  ];
  const request = new Request(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'fixture',
      stream: true,
      store: false,
      input,
    }),
  });
  const prepared = await prepareOpenAiResponsesRequest(
    request,
    'fixture',
    false,
  );
  const payload = await prepared.json();
  expect(payload).toMatchObject({
    input: [
      {
        type: 'function_call',
        call_id: 'paired',
        name: 'lookup',
        arguments: '{}',
      },
      input[1],
    ],
  });
  expect(payload.input[0]).not.toHaveProperty('id');
});

it('links only valid actual citations at character offsets, with interleaved item and content identities', async () => {
  const source = citation('https://weather.example/a(b)');
  const content2 = citation('https://news.example/');
  const unrelated = citation('https://unrelated.example/');
  const first = answer(
    'a',
    text('天气。', [source]),
    text('🙂好呀。', [
      citation('javascript:alert(1)'),
      citation('https://user:pw@invalid.example/'),
      citation('https://invalid.example/', 0, 99),
      { type: 'file_citation', url: 'https://invalid.example/' },
    ]),
  );
  const input = Buffer.concat([
    annotation('a', 0, source),
    annotation('b', 0, unrelated),
    annotation('a', 1, content2),
    first,
    answer('b', text('消息。')),
  ]);
  function* chunks() {
    for (let i = 0; i < input.length; i += 7) yield input.subarray(i, i + 7);
  }
  const output = await project(chunks(), true);
  expect(parts(output.at(-2)!)).toEqual([
    '天气 [来源](https://weather.example/a%28b%29)。',
    '🙂好 [来源](https://news.example/)呀。',
  ]);
  expect(parts(output.at(-1)!)).toEqual([
    '消息 [来源](https://unrelated.example/)。',
  ]);
});

it('isolates attempt state and passes non-citation or oversized frames through', async () => {
  const token = 'https://only-in-a.example/';
  const complete = answer('same-id', text('没有引用'));
  const tool = frame({
    type: 'response.output_item.done',
    item: {
      id: 'same-id',
      type: 'web_search_call',
      action: { sources: [token] },
    },
  });
  const large = Buffer.concat([
    Buffer.alloc(1024 * 1024 + 1, 120),
    Buffer.from('\r\n\r\n'),
  ]);
  const [a, b] = await Promise.all([
    project(
      [
        annotation('same-id', 0, citation(token)),
        tool,
        complete,
        annotation('new-id', 0, citation(token, 0, 0)),
        large.subarray(0, -1),
        Buffer.concat([large.subarray(-1), answer('new-id', text('🙂好'))]),
      ],
      true,
    ),
    project([complete], true),
  ]);
  expect(b).toEqual([complete]);
  expect(a[1]).toEqual(tool);
  expect(parts(a[2]!)).toEqual([`没有 [来源](${token})引用`]);
  const received = Buffer.concat(a.slice(4));
  expect(received.subarray(0, large.length)).toEqual(large);
  expect(parts(received.subarray(large.length))).toEqual([
    `🙂 [来源](${token})好`,
  ]);
});

it('releases discarded offsets at item completion and accepts CR-only event framing', async () => {
  const first = Array.from({ length: 128 }, (_, i) =>
    annotation('first', 0, citation('https://stale.example/' + i, 0, 99)),
  );
  const uncited = answer('first', text('好'));
  const second = Buffer.concat([
    annotation('second', 0, citation('https://source.example/', 0, 0)),
    answer('second', text('界。')),
  ])
    .toString('utf8')
    .replaceAll('\r\n', '\r');
  const output = await project(
    [
      ...first,
      uncited,
      ...Array.from(Buffer.from(second), (byte) => Uint8Array.of(byte)),
    ],
    true,
  );
  expect(output[128]).toEqual(uncited);
  const result = Buffer.concat(output);
  const done = result
    .toString('utf8')
    .split('event: response.output_item.done')
    .at(-1)!;
  expect(parts(Buffer.from(done))).toEqual([
    '界 [来源](https://source.example/)。',
  ]);
});

it('coalesces only adjacent tool deltas with the same response, item, index and event type', async () => {
  const first = delta('first');
  const otherIndex = delta('index', { output_index: 1 });
  const otherItem = delta('item', { item_id: 'other', output_index: 1 });
  const otherResponse = delta('response', { response_id: 'resp_2' });
  const custom = (value: string) =>
    delta(value, {
      type: 'response.custom_tool_call_input.delta',
      response_id: 'resp_2',
    });
  const comment = Buffer.from(': heartbeat\n\n');
  const cursor = Buffer.concat([
    Buffer.from('id: upstream-cursor\n'),
    delta('cursor'),
  ]);
  const extension = delta('extension', { server_extension: true });
  const skippedSequence = delta('gap', { sequence_number: 5 });
  const terminal = frame({
    type: 'response.completed',
    response: { id: 'resp_2' },
  });
  const output = await project([
    Buffer.concat([
      first,
      delta('a'),
      delta('b'),
      otherIndex,
      otherItem,
      otherResponse,
      custom('x'),
      custom('y'),
      comment,
      delta('c'),
      cursor,
      extension,
      delta('d', { sequence_number: 1, obfuscation: 'padding-1' }),
      delta('e', { sequence_number: 2, obfuscation: 'padding-2' }),
      skippedSequence,
      terminal,
    ]),
  ]);
  expect(events(output).map((event) => event.delta)).toEqual([
    'first',
    'ab',
    'index',
    'item',
    'response',
    'xy',
    'c',
    'cursor',
    'extension',
    'de',
    'gap',
    undefined,
  ]);
  expect(events(output).at(-3)).toMatchObject({
    sequence_number: 2,
    obfuscation: 'padding-2',
  });
  for (const untouched of [
    first,
    otherIndex,
    otherItem,
    otherResponse,
    comment,
    cursor,
    extension,
    skippedSequence,
    terminal,
  ])
    expect(output).toContainEqual(untouched);
});

it('preserves byte-split UTF-8, escapes, split surrogate pairs and a truncated tail', async () => {
  const argumentsParts = [
    '{"value":"',
    '界',
    '\\u4',
    'e2d',
    '\ud83d',
    '\ude42',
    '"}',
  ];
  const tail = Buffer.from('data: {"type":"response.completed');
  const input = Buffer.concat([
    ...argumentsParts.map((part) => delta(part)),
    tail,
  ]);
  const output = await project(
    Array.from(input, (byte) => Uint8Array.of(byte)),
  );
  expect(output.at(-1)).toEqual(tail);
  const joined = events(output.slice(0, -1))
    .map((event) => event.delta)
    .join('');
  expect(joined).toBe(argumentsParts.join(''));
  expect(JSON.parse(joined)).toEqual({ value: '界中🙂' });
});

it('bounds batches in UTF-8 bytes and publishes only aggregate diagnostics', async () => {
  const timing = channel('allrice:model-gateway:responses-sse');
  const messages: unknown[] = [];
  const receive = (message: unknown) => messages.push(message);
  timing.subscribe(receive);
  try {
    const size = 12 * 1024;
    const fragment = '界ab界'; // Eight UTF-8 bytes.
    const input = Buffer.concat(
      Array.from({ length: size / 8 }, () => delta(fragment)),
    );
    const output = await collect(
      projectOpenAiResponsesSse(
        vi
          .fn()
          .mockResolvedValueOnce({ done: false, value: input })
          .mockResolvedValueOnce({ done: true }),
        new AbortController().signal,
        false,
        { nativeCallId: 'call', attemptId: 'attempt' },
      ),
    );
    const batches = events(output).map((event) => event.delta as string);
    expect(batches.join('')).toBe(fragment.repeat(size / 8));
    expect(batches.length).toBeLessThan(size / 8);
    expect(
      Math.max(...batches.map((part) => Buffer.byteLength(part))),
    ).toBeLessThanOrEqual(4096);
    expect(messages).toEqual([
      {
        nativeCallId: 'call',
        attemptId: 'attempt',
        inputDeltas: size / 8,
        outputDeltas: batches.length,
        argumentBytes: size,
        yields: expect.any(Number),
        maxLoopLagMs: expect.any(Number),
      },
    ]);
  } finally {
    timing.unsubscribe(receive);
  }
});

it('shares a macrotask budget across active pulls without reading ahead', async () => {
  await nextTurn();
  vi.useFakeTimers({ toFake: ['performance'] });
  const first = frame({ type: 'response.output_text.delta', delta: 'a' });
  const second = frame({ type: 'response.output_text.delta', delta: 'b' });
  const read = vi.fn().mockResolvedValue({
    done: false,
    value: Buffer.concat([first, second]),
  });
  const signal = new AbortController().signal;
  const early = projectOpenAiResponsesSse(read, signal, false);
  const late = projectOpenAiResponsesSse(read, signal, false);
  const io = vi.fn();
  setImmediate(io);
  try {
    expect((await early.next()).value).toEqual(first);
    vi.advanceTimersByTime(4);
    expect((await late.next()).value).toEqual(first);
    expect(io).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3);
    expect((await late.next()).value).toEqual(second);
    expect(io).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all([early.return(), late.return()]);
    vi.useRealTimers();
  }
});

it('yields and flushes an expired batch during consecutive partial reads', async () => {
  await nextTurn();
  vi.useFakeTimers({ toFake: ['performance'] });
  const first = delta('first');
  const second = delta('second');
  const fragmented = frame({
    type: 'response.output_text.delta',
    delta: 'a'.repeat(64 * 1024),
  });
  let offset = 0;
  let offsetAtIo = 0;
  setImmediate(() => {
    offsetAtIo = offset;
  });
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      done: false,
      value: Buffer.concat([first, second]),
    })
    .mockImplementation(async () => {
      if (offset >= fragmented.length) return { done: true, value: undefined };
      const value = fragmented.subarray(offset, (offset += 1024));
      vi.advanceTimersByTime(1);
      return { done: false, value };
    });
  const stream = projectOpenAiResponsesSse(
    read,
    new AbortController().signal,
    false,
  );
  try {
    expect((await stream.next()).value).toEqual(first);
    expect((await stream.next()).value).toEqual(second);
    expect(offsetAtIo).toBeGreaterThan(0);
    expect(offsetAtIo).toBeLessThan(offset);
    expect(offset).toBeLessThan(fragmented.length);
    expect((await stream.next()).value).toEqual(fragmented);
  } finally {
    await stream.return();
    vi.useRealTimers();
  }
});

it('keeps the LF of a split CRLF in the original SSE bytes', async () => {
  const first = frame({ type: 'fixture.first' });
  const second = frame({ type: 'fixture.second' });
  expect(
    Buffer.concat(
      await project([first.subarray(0, -1), first.subarray(-1), second]),
    ),
  ).toEqual(Buffer.concat([first, second]));
});

it.each(['deadline', 'error', 'abort'] as const)(
  'handles a parked read on %s with at most one read ahead of SDK demand',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stop = new AbortController();
    const delivered = delta('first');
    const children = vi.fn();
    const parked = deferred<ReadableStreamReadResult<Uint8Array>>();
    const reading = deferred();
    const raw = vi
      .fn()
      .mockResolvedValueOnce({
        done: false,
        value: Buffer.concat([delivered, delta('second')]),
      })
      .mockImplementationOnce(() => {
        reading.resolve();
        return parked.promise;
      })
      .mockResolvedValue({ done: true });
    const stream = projectOpenAiResponsesSse(raw, stop.signal, false);
    try {
      expect((await stream.next()).value).toEqual(delivered);
      expect(raw).toHaveBeenCalledTimes(1);
      const pending = stream.next();
      await reading.promise;
      const failure = new Error('fixture stopped');
      if (mode === 'abort') {
        stop.abort(failure);
        parked.resolve({ done: true, value: undefined });
        await expect(pending).rejects.toBe(failure);
      } else if (mode === 'error') {
        parked.reject(failure);
        expect((await pending).value).toEqual(delta('second'));
        await expect(stream.next()).rejects.toBe(failure);
      } else {
        await vi.advanceTimersByTimeAsync(32);
        expect((await pending).value).toEqual(delta('second'));
        const next = stream.next().then(children);
        await Promise.resolve();
        expect(children).not.toHaveBeenCalled();
        parked.resolve({ done: true, value: undefined });
        await next;
        expect(children).toHaveBeenCalledWith({ done: true, value: undefined });
      }
      expect(raw).toHaveBeenCalledTimes(2);
    } finally {
      parked.resolve({ done: true, value: undefined });
      await stream.return();
      vi.useRealTimers();
    }
  },
);
