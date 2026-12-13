import { expect, it } from 'vitest';
import { adoptedMemoryMessage } from './allrice-jsonrpc-implementation.mjs';
import { observeOriginalRequest } from './allrice-native-web-owner.mjs';
const start = { type: 'turn/start' };
const step = { type: 'step/start' };
const text = (id, seq, kind = 'user', value = '周报先列风险') => ({
  type: 'user/message',
  seq,
  data: { id, source: { kind }, content: [{ type: 'text', text: value }] },
});
const human = text('first', 1);
const external = { type: 'tool/call', data: { name: 'shell' } };
const steer = {
  type: 'allrice/input/request',
  data: { inputId: 'steer', messageId: 'second' },
};
const reply = (...names) => ({
  type: 'assistant/message',
  data: {
    message: { content: names.map((name) => ({ type: 'tool-call', name })) },
  },
});
const write = reply('workspace_memory_remember');
const read = reply('workspace_memory_read');
const end = { type: 'step/end' };
const first = [start, step, text('runtime', 0, 'runtime-context'), human];
it('binds the sole adopted message at the first rc.2 tool dispatch and after a memory read', () => {
  const proof = { messageId: 'first', sequence: 1 };
  expect(adoptedMemoryMessage([...first, write], 'first')).toEqual(proof);
  const afterRead = [
    external,
    ...first,
    read,
    { type: 'tool/call', data: { name: 'workspace_memory_read' } },
    end,
    step,
    write,
  ];
  expect(adoptedMemoryMessage(afterRead, 'first')).toEqual(proof);
  expect(adoptedMemoryMessage([...first, steer, write], 'first')).toEqual(
    proof,
  );
});
it('binds a journaled steer only on its adopted step and rejects ambiguous or unfinished groups', () => {
  const second = text('second', 8);
  const next = [...first, read, steer, end, step];
  expect(adoptedMemoryMessage([...next, second, write], 'first')).toEqual({
    messageId: 'second',
    sequence: 8,
    inputId: 'steer',
  });
  for (const events of [
    [...next, second],
    [...first, steer, second, write],
    [start, human, step, write],
    [...first, write, steer, second],
    [...first, step, write],
    [...first, end, step, write],
    [...next, text('forged', 8), write],
    [...first, reply('workspace_memory_remember', 'web')],
  ])
    expect(adoptedMemoryMessage(events, 'first')).toBeUndefined();
});
it('does not accept a forged user, file, prior or simultaneous external source, or sensitive input', () => {
  for (const event of [
    external,
    text('fake', 3),
    text('first', 2, 'user', '[allrice-file:v1:file]'),
    text('other', 2, 'session-reference'),
    {
      ...human,
      data: { ...human.data, source: { kind: 'user', sensitive: true } },
    },
    { ...human, data: { ...human.data, content: [{ type: 'image' }] } },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'tool-call', name: 'web' }] } },
    },
  ]) {
    expect(
      adoptedMemoryMessage(
        [...first, event, read, end, step, steer, text('second', 8), write],
        'first',
      ),
    ).toBeUndefined();
  }
});

const nativeOrigin = { delegated: false, prompts: [{ messageId: 'first' }] };
function nativeMemoryAttempt(extra, origin = nativeOrigin) {
  const events = [start, step, human, ...extra].map((event, seq) => ({
    ...event,
    seq,
  }));
  events[0].data = { turn: 1 };
  return observeOriginalRequest(
    { events, inheritedEventCount: 0 },
    events.length - 1,
    1,
    origin,
  );
}

it('retains a single adopted human alongside stock first-step advisories', () => {
  const advisory = (source) => ({
    ...text('advisory', 0),
    data: { ...text('advisory', 0).data, source },
  });
  expect(
    nativeMemoryAttempt([
      advisory({
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [{ name: 'unit', description: 'Fixture' }],
      }),
      advisory({
        kind: 'model-selection',
        form: 'notice',
        summary: 'Selected model',
      }),
      advisory({
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'Tool reminder',
      }),
    ]),
  ).toMatchObject({ firstMemoryAttempt: true, memoryWriteEligible: true });

  for (const event of [
    advisory({
      kind: 'skill-catalog',
      form: 'catalog',
      entries: [{ name: 'unit' }],
    }),
    {
      ...advisory({ kind: 'compact-checkpoint', compactionId: 'fixture' }),
      surfaceOp: { op: 'replace' },
      sourceEventSeqs: [0, 1, 2],
    },
    advisory({ kind: 'runtime-context', allriceSessionReference: 'other' }),
    advisory({ kind: 'time-context', sensitive: true }),
    {
      ...advisory({ kind: 'time-context' }),
      data: {
        source: { kind: 'time-context' },
        content: [{ type: 'image' }],
      },
    },
    text('attachment', 0, 'runtime-context', '[allrice-file:v1:fixture]'),
  ])
    expect(nativeMemoryAttempt([event]).memoryWriteEligible).toBe(false);
  expect(
    nativeMemoryAttempt([], { ...nativeOrigin, delegated: true }).human,
  ).toBeNull();
});

it('gates later attempts on the actual journaled result and its call lineage', () => {
  const call = {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'external', name: 'web_search' },
  };
  const result = {
    type: 'tool/result',
    sourceEventSeqs: [3],
    data: { turn: 1, step: 1, message: { toolCallId: 'external' } },
  };
  expect(nativeMemoryAttempt([call]).memoryWriteEligible).toBe(true);
  expect(
    nativeMemoryAttempt([call, result, end, step]).memoryWriteEligible,
  ).toBe(false);
  expect(
    nativeMemoryAttempt([
      { ...call, data: { ...call.data, name: 'mcp__allrice__memory_read' } },
      result,
      end,
      step,
    ]).memoryWriteEligible,
  ).toBe(true);
  expect(
    nativeMemoryAttempt([{ ...result, sourceEventSeqs: [2] }])
      .memoryWriteEligible,
  ).toBe(false);
});
