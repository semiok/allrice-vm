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
import {
  indexNativeInboxAcceptances,
  nativeDispatchInboxOutcome,
  nativeInboxFacts,
} from './account-capabilities/native-proof.js';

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

it('recovers the same empty queued retry after a lost reply and fences conflicting evidence', () => {
  const scopeId = randomUUID();
  const retry = createUserMessage({
    content: [],
    source: {
      kind: 'retry',
      rpcId: requestId,
      principal: {
        kind: 'allrice-d-entry',
        scopeId,
        identity: {
          organizationId: randomUUID(),
          workspaceId: randomUUID(),
          personId: randomUUID(),
          employeeInstanceId: randomUUID(),
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
          threadId: randomUUID(),
        },
      },
    },
  });
  const target = {
    ...wanted,
    messageId: retry.id,
    continuation: true as const,
    scopeId,
    source: 'prompt' as const,
  };
  const splice = {
    ...insertion,
    data: { ...insertion.data, inserted: [retry] },
  };
  expect(nativeDispatchInboxOutcome(events(splice), target)).toMatchObject({
    kind: 'accepted',
    receipt: { messageId: retry.id, cursor: 0, terminal: null },
  });
  expect(
    nativeDispatchInboxOutcome(events(splice), {
      ...target,
      continuation: undefined,
    }),
  ).toEqual({ kind: 'unknown' });
  expect(
    nativeDispatchInboxOutcome(events(splice), {
      ...target,
      scopeId: randomUUID(),
    }),
  ).toEqual({ kind: 'unknown' });
  expect(readPendingAccountRecovery(events(splice), target)?.message).toEqual(
    retry,
  );
  const cancellation = {
    ...removed,
    data: { ...removed.data, outcome: 'canceled' as const },
  };
  const moved = {
    ...splice,
    seq: SessionSeq(2),
  };
  const originalProof = readPendingAccountRecovery(events(splice), target);
  expect(readAccountRecoveryCut(events(splice, cancellation), target)).toEqual({
    kind: 'discarded',
    ...originalProof,
  });
  expect(
    readPendingAccountRecovery(events(splice, cancellation, moved), target),
  ).toEqual(originalProof);
  expect(
    readPendingAccountRecovery(events(splice, cancellation, moved), {
      ...target,
      scopeId: undefined,
    }),
  ).toBeNull();
  expect(readPendingAccountRecovery(events(splice), wanted)).toBeNull();
  const other = createUserMessage({
    content: retry.content,
    source: retry.source,
  });
  const duplicate = {
    ...splice,
    seq: SessionSeq(1),
    data: { ...splice.data, inserted: [other] },
  };
  expect(nativeDispatchInboxOutcome(events(splice, duplicate), target)).toEqual(
    { kind: 'unknown' },
  );
  const begin = {
    type: 'turn/start' as const,
    seq: SessionSeq(1),
    time: 1,
    data: { turn: 1 },
  };
  const claimed = { ...removed, seq: SessionSeq(2) };
  const returned = { ...splice, seq: SessionSeq(3) };
  const retired = { ...cancellation, seq: SessionSeq(4) };
  const failed = {
    type: 'turn/end' as const,
    seq: SessionSeq(5),
    time: 5,
    data: {
      turn: 1,
      reason: {
        kind: 'error' as const,
        error: {
          code: 'MODEL_SWITCH_COMPACTION_FAILED',
          message: 'summary unavailable',
        },
      },
    },
  };
  expect(
    nativeInboxFacts(events(splice, begin, claimed, returned, failed), target)
      ?.terminal,
  ).toBeNull();
  expect(
    nativeInboxFacts(
      events(splice, begin, claimed, returned, retired, failed),
      {
        ...target,
        terminalDetails: true,
      },
    ),
  ).toMatchObject({ terminal: 'failed', terminalTurn: 1, cursor: 0 });
  expect(
    nativeInboxFacts(
      events(splice, begin, claimed, returned, retired, failed, {
        ...returned,
        seq: SessionSeq(6),
      }),
      target,
    )?.terminal,
  ).toBeNull();

  const ordinaryReturned = {
    ...returned,
    data: { ...returned.data, inserted: [original] },
  };
  const originalCut = {
    ...wanted,
    source: 'prompt' as const,
    terminalDetails: true as const,
  };
  expect(
    nativeInboxFacts(
      events(insertion, begin, claimed, ordinaryReturned, failed),
      originalCut,
    )?.terminal,
  ).toBeNull();
  expect(
    nativeInboxFacts(
      events(insertion, begin, claimed, ordinaryReturned, retired, failed),
      originalCut,
    ),
  ).toMatchObject({
    terminal: 'failed',
    terminalTurn: 1,
    messageId: original.id,
  });
  const waiting = events(
    splice,
    {
      type: 'turn/start',
      seq: SessionSeq(1),
      time: 0,
      data: { turn: 1 },
    },
    {
      type: 'user/message',
      seq: SessionSeq(2),
      time: 0,
      data: retry,
      surfaceOp: 'append',
    },
    {
      type: 'turn/end',
      seq: SessionSeq(3),
      time: 0,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  );
  expect(
    nativeInboxFacts(waiting, { ...target, terminalDetails: true }),
  ).toMatchObject({
    messageId: retry.id,
    cursor: 0,
    terminal: 'succeeded',
    terminalTurn: 1,
  });
  expect(indexNativeInboxAcceptances(waiting)(target)?.cursor).toBe(0);
  expect(readPendingAccountRecovery(waiting, target)).toBeNull();
  expect(
    nativeDispatchInboxOutcome(
      { ...events(splice), inheritedEventCount: SessionLogOffset(1) },
      target,
    ),
  ).toEqual({ kind: 'unknown' });
});
