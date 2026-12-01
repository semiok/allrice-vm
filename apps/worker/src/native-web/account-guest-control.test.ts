import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import {
  createAssistantMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  nativeDelegationIssuer,
  nativeDelegationReceipt,
  nativeDelegationResult,
  nativeInboxFacts,
  submitAccountWriteReceipt,
} from './account-guest-control.js';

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

it('accepts only the direct native tool call in the current human turn', () => {
  const callId = 'exact-delegation-call' as Extract<
    SessionEvent,
    { type: 'tool/call' }
  >['data']['callId'];
  const call: SessionEvent = {
    type: 'tool/call',
    seq: SessionSeq(3),
    time: 3,
    data: {
      turn: 1,
      step: 1,
      callId,
      name: 'delegate_to_colleague',
      arguments: '{}',
    },
  };
  const events = [insertion, start, used, call];
  expect(nativeDelegationIssuer(log(events), callId)).toBe(prompt.id);
  expect(nativeDelegationIssuer(log(events), 'forged')).toBeNull();
  expect(nativeDelegationIssuer(log(events, 4), callId)).toBeNull();
  expect(nativeDelegationIssuer(log([start, call]), callId)).toBeNull();
  expect(
    nativeDelegationIssuer(
      log([...events, { ...completed, seq: SessionSeq(4) }]),
      callId,
    ),
  ).toBeNull();
});

it('finds one durable native input by its original delegation request without replay', () => {
  const requestId = 'c'.repeat(64) as SessionRequestId;
  const input = createUserMessage({
    content: prompt.content,
    source: { kind: 'user', rpcId: requestId },
  });
  const other = createUserMessage({
    content: prompt.content,
    source: { kind: 'user', rpcId: requestId },
  });
  const inserted: SessionEvent = {
    ...insertion,
    data: { ...insertion.data, inserted: [input] },
  };
  expect(nativeDelegationReceipt(log([inserted]), requestId)).toMatchObject({
    messageId: input.id,
    cursor: 0,
  });
  expect(nativeDelegationReceipt(log([inserted], 1), requestId)).toBeNull();
  expect(nativeDelegationReceipt(log([inserted]), 'a'.repeat(64))).toBeNull();
  expect(
    nativeDelegationReceipt(
      log([
        {
          ...inserted,
          data: {
            ...inserted.data,
            inserted: [input, other],
          },
        },
      ]),
      requestId,
    ),
  ).toBeNull();
});

it('projects only completed text from the accepted delegation turn', () => {
  const assistant: SessionEvent = {
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: SessionSeq(3),
    time: 3,
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'I completed the delegated task.' }],
        source: { provider: 'fixture', model: 'fixture' },
      }),
      stream: [],
    },
  };
  const events = [
    insertion,
    start,
    used,
    assistant,
    { ...completed, seq: SessionSeq(4) },
    { ...start, seq: SessionSeq(5), data: { turn: 2 } },
    {
      ...assistant,
      seq: SessionSeq(6),
      data: {
        ...assistant.data,
        turn: 2,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'A later unrelated reply' }],
          source: { provider: 'fixture', model: 'fixture' },
        }),
      },
    },
  ];
  expect(
    nativeDelegationResult(log(events), prompt.id, original.requestId),
  ).toBe('I completed the delegated task.');
  expect(
    nativeDelegationResult(log(events), prompt.id, 'other-request'),
  ).toBeNull();
  expect(
    nativeDelegationResult(
      log(events.slice(0, 4)),
      prompt.id,
      original.requestId,
    ),
  ).toBeNull();
  expect(
    nativeDelegationResult(log(events, 5), prompt.id, original.requestId),
  ).toBeNull();
});

it('delivers the original namespace receipt after transient response loss', async () => {
  const closing = new AbortController();
  const lost = Error('receipt response lost after commit');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValueOnce(lost)
    .mockRejectedValueOnce(Error('Worker restarting'))
    .mockResolvedValue(undefined);
  try {
    await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
      lost,
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
  } finally {
    closing.abort();
  }
});

it('allows one final send during retirement and leaves no retry timer active', async () => {
  const closing = new AbortController();
  const lost = Error('old Guest lost egress');
  const send = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockRejectedValue(lost);
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  closing.abort();
  await expect(submitAccountWriteReceipt(send, closing.signal)).rejects.toBe(
    lost,
  );
  await delay(160);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
});
