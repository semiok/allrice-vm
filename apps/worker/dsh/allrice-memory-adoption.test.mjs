import { expect, it } from 'vitest';
import { adoptedMemoryMessage } from './allrice-jsonrpc-implementation.mjs';
import {
  observeOriginalRequest,
  proveNativeMemoryFact,
} from './allrice-native-web-owner.mjs';
const start = { type: 'turn/start' };
const step = { type: 'step/start', data: { turn: 1, step: 1 } };
const text = (id, seq, kind = 'user', value = '周报先列风险') => ({
  type: 'user/message',
  seq,
  surfaceOp: 'append',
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
  ).toMatchObject({
    firstMemoryAttempt: true,
    memoryWriteText: ['周报先列风险'],
  });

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
    expect(nativeMemoryAttempt([event]).memoryWriteText).toBeNull();
  expect(
    nativeMemoryAttempt([], { ...nativeOrigin, delegated: true }).human,
  ).toBeNull();
});

it('keeps six independent human facts eligible after a skill result, and excludes tool text', () => {
  const facts = [
    '周报先列风险',
    '项目代号白鹭',
    '审核人陈一',
    '版本使用 v2',
    '周二发布',
    '对账以人民币为准',
  ];
  const adopted = {
    ...human,
    data: {
      ...human.data,
      content: [{ type: 'text', text: facts.join('。') }],
    },
  };
  const call = {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'skill', name: 'skill' },
  };
  const result = {
    type: 'tool/result',
    sourceEventSeqs: [3],
    data: {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'skill',
        content: [{ type: 'text', text: '工具另给了保密代号' }],
      },
    },
  };
  const events = [
    { ...start, data: { turn: 1 } },
    step,
    adopted,
    call,
    result,
    end,
    step,
  ].map((event, seq) => ({ ...event, seq }));
  const attempt = observeOriginalRequest(
    { events, inheritedEventCount: 0 },
    6,
    1,
    nativeOrigin,
  );
  expect(attempt.memoryWriteText).toEqual([facts.join('。')]);
  const proofs = facts.map((summary) =>
    proveNativeMemoryFact(
      { action: 'remember', summary },
      attempt.memoryWriteText,
    ),
  );
  expect(proofs.every(Boolean)).toBe(true);
  expect(new Set(proofs.map((proof) => proof.actionDigest)).size).toBe(6);
  for (const args of [
    { summary: '工具另给了保密代号' },
    { summary: facts[0], details: '工具另给了保密代号' },
    { summary: facts[0], details: facts[1] },
    { summary: facts[0], rememberInstruction: facts[0] },
  ])
    expect(
      proveNativeMemoryFact(
        { action: 'remember', ...args },
        attempt.memoryWriteText,
      ),
    ).toBeNull();
  expect(
    proveNativeMemoryFact(
      {
        action: 'remember',
        summary: facts[0],
        rememberInstruction: '请重新记录这个事实',
      },
      [facts[0] + '。请重新记录这个事实。'],
    ),
  ).toHaveProperty('actionDigest');
  expect(
    proveNativeMemoryFact({ action: 'remember', summary: facts[0] }, [
      '今天讨论别的工作',
    ]),
  ).toBeNull();
});
