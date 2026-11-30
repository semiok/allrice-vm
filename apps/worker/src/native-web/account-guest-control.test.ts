import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { expect, it } from 'vitest';
import { nativeInboxFacts } from './account-guest-control.js';

const prompt = createUserMessage({
  content: [{ type: 'text', text: 'original input' }],
  source: {
    kind: 'user',
    rpcId: 'issued-request' as SessionRequestId,
  },
});

function log(events: readonly SessionEvent[], inherited = 0) {
  return { events, inheritedEventCount: SessionLogOffset(inherited) };
}

const insertion: SessionEvent = {
  type: 'agent/inbox/spliced',
  seq: SessionSeq(0),
  time: 0,
  data: { target: 'next-turn', start: 0, inserted: [prompt] },
};
const start: SessionEvent = {
  type: 'turn/start',
  seq: SessionSeq(1),
  time: 1,
  data: { turn: 1 },
};
const used: SessionEvent = {
  type: 'user/message',
  surfaceOp: 'append',
  seq: SessionSeq(2),
  time: 2,
  data: prompt,
};
const completed: SessionEvent = {
  type: 'turn/end',
  seq: SessionSeq(3),
  time: 3,
  data: { turn: 1, reason: { kind: 'completed' } },
};
const original = {
  messageId: prompt.id,
  requestId: 'issued-request',
  source: 'prompt',
} as const;

it('acknowledges the original inbox splice before the model consumes it', () => {
  expect(nativeInboxFacts(log([insertion]), original)).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 0,
    terminal: null,
  });
  expect(
    nativeInboxFacts(log([insertion, start, used, completed]), original),
  ).toEqual({
    messageId: prompt.id,
    cursor: 0,
    observedCursor: 3,
    terminal: 'succeeded',
  });
});

it('rejects another request, a mislabeled schedule and inherited events', () => {
  const events = [insertion, start, used, completed];
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      requestId: 'forged',
    }),
  ).toBeNull();
  expect(
    nativeInboxFacts(log(events), {
      ...original,
      source: 'schedule',
    }),
  ).toBeNull();
  expect(nativeInboxFacts(log(events, events.length), original)).toBeNull();
});

it('does not attach another turn terminal to the accepted message', () => {
  const other = { ...completed, data: { ...completed.data, turn: 2 } };
  expect(
    nativeInboxFacts(log([insertion, start, used, other]), original),
  ).toMatchObject({ cursor: 0, observedCursor: 3, terminal: null });
});
