import { randomUUID } from 'node:crypto';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { expect, it } from 'vitest';
import {
  readAccountRecoveryCut,
  readPendingAccountRecovery,
} from './account-pending-recovery.js';

const requestId = randomUUID() as SessionRequestId;
const original = createUserMessage({
  content: [{ type: 'text', text: 'accepted input' }],
  source: {
    kind: 'user',
    rpcId: requestId,
    principal: { kind: 'allrice-d-entry', scopeId: randomUUID() },
  },
});
const insertion: SessionEvent = {
  type: 'agent/inbox/spliced',
  seq: SessionSeq(0),
  time: 0,
  data: { target: 'next-turn', start: 0, inserted: [original] },
};
const removed: SessionEvent = {
  type: 'agent/inbox/spliced',
  seq: SessionSeq(1),
  time: 1,
  data: { target: 'next-turn', start: 0, inserted: [], removedCount: 1 },
};
const wanted = {
  nativeSessionId: randomUUID(),
  requestId,
  cursor: 0,
  messageId: original.id,
};
const events = (...events: SessionEvent[]) => ({
  events,
  inheritedEventCount: SessionLogOffset(0),
});

it('proves an exact unclaimed native pending message and retains its source', () => {
  const proof = readPendingAccountRecovery(events(insertion), wanted);
  expect(proof?.checkpointId).toMatch(/^[0-9a-f]{64}$/);
  expect(proof?.message).toBe(original);
  expect(
    readPendingAccountRecovery(events(insertion), {
      ...wanted,
      requestId: 'alien',
    }),
  ).toBeNull();
  expect(
    readPendingAccountRecovery(events(insertion), { ...wanted, cursor: 1 }),
  ).toBeNull();
});

it('refuses consumed, parked-with-other-work, inherited or already relocated messages', () => {
  const kept = { ...insertion, seq: SessionSeq(2) };
  expect(
    readPendingAccountRecovery(events(insertion, removed), wanted),
  ).toBeNull();
  expect(
    readPendingAccountRecovery(events(insertion, removed, kept), wanted),
  ).toBeNull();
  expect(
    readPendingAccountRecovery(
      {
        events: [insertion],
        inheritedEventCount: SessionLogOffset(1),
      },
      wanted,
    ),
  ).toBeNull();
  const nextStep: SessionEvent = {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(1),
    time: 1,
    data: {
      target: 'next-step',
      start: 0,
      inserted: [createUserMessage({ content: [], source: { kind: 'user' } })],
    },
  };
  expect(
    readPendingAccountRecovery(events(insertion, nextStep), wanted),
  ).toBeNull();
  expect(
    readPendingAccountRecovery(
      events(insertion, {
        type: 'user/message',
        surfaceOp: 'append',
        seq: SessionSeq(1),
        time: 1,
        data: original,
      }),
      wanted,
    ),
  ).toBeNull();
});

it('settles an exact native queue cancellation even after the RPC reply is lost', () => {
  const cancelled: SessionEvent = {
    ...removed,
    data: { ...removed.data, outcome: 'canceled' },
  };
  const checkpointId = readPendingAccountRecovery(
    events(insertion),
    wanted,
  )?.checkpointId;
  expect(readAccountRecoveryCut(events(insertion, cancelled), wanted)).toEqual({
    kind: 'discarded',
    checkpointId,
    message: original,
  });
  expect(
    readPendingAccountRecovery(events(insertion, cancelled), wanted),
  ).toBeNull();
  expect(readAccountRecoveryCut(events(insertion, removed), wanted)).toBeNull();
  expect(
    readAccountRecoveryCut(
      events(insertion, cancelled, { ...insertion, seq: SessionSeq(2) }),
      wanted,
    ),
  ).toBeNull();
});
