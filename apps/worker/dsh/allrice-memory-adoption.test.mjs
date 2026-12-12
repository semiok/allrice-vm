import { expect, it } from 'vitest';
import { adoptedMemoryMessage } from './allrice-jsonrpc-implementation.mjs';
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
it('binds the actual sole adopted human group and permits only same-root memory results', () => {
  const allowed = [
    external,
    start,
    text('runtime', 0, 'runtime-context'),
    human,
    step,
    { type: 'tool/call', data: { name: 'workspace_memory_read' } },
    step,
  ];
  expect(adoptedMemoryMessage(allowed, 'first')).toEqual({
    messageId: 'first',
    sequence: 1,
  });
  expect(
    adoptedMemoryMessage([...allowed, steer, text('second', 8), step], 'first'),
  ).toEqual({ messageId: 'second', sequence: 8, inputId: 'steer' });
  expect(
    adoptedMemoryMessage([...allowed, steer, text('second', 8)], 'first'),
  ).toBeUndefined();
  expect(
    adoptedMemoryMessage(
      [start, human, steer, text('second', 3), step],
      'first',
    ),
  ).toBeUndefined();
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
        [start, human, step, event, step, steer, text('second', 8), step],
        'first',
      ),
    ).toBeUndefined();
  }
});
