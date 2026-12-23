import { randomUUID } from 'node:crypto';
import { GoalId } from '@deepseek-ai/dsh-goal';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import {
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-title';
import { expect, it } from 'vitest';
import { checkNativeReceipts } from './dsh-native-release-check.js';

function requeuedPrompt() {
  const owner = {
    organizationId: randomUUID(),
    personId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const requestId = randomUUID();
  const scopeId = randomUUID();
  function promptSource(nativeRequestId: string) {
    return {
      kind: 'user' as const,
      rpcId: nativeRequestId,
      principal: {
        kind: 'allrice-d-entry' as const,
        scopeId,
        identity: {
          ...owner,
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
        },
        requeuedPrompt: { requestId, nativeRequestId },
      },
    };
  }
  const source = promptSource(randomUUID());
  const message = createUserMessage({
    source,
    content: [{ type: 'text', text: 'Transferred steer' }],
  });
  const taskId = randomUUID();
  const hostGeneration = randomUUID();
  const queue = {
    kind: 'queue',
    owner,
    id: message.id,
    cursor: 0,
    source: 'prompt',
    requestId,
    nativeRequestId: source.rpcId,
    scopeId,
    operation: 'dispatch',
    attemptId: scopeId,
    legacyDelegation: false,
    fenceMatched: true,
    checkpointSource: null,
    taskId,
    queueState: 'uncertain',
    recoveryPending: true,
    acceptanceCommitted: true,
    closedFenceGenerations: [hostGeneration],
  };
  const fence = {
    kind: 'fence',
    owner,
    id: message.id,
    cursor: 1,
    executionId: taskId,
    hostGeneration,
  };
  const session = {
    ...owner,
    vmId: randomUUID(),
    nativeSessionId: randomUUID(),
    parentNativeSessionId: null,
    receipts: [queue, fence],
  };
  function journal(adopted: UserMessage): SessionEvent[] {
    return [
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(0),
        time: 0,
        data: { target: 'next-turn', start: 0, inserted: [message] },
      },
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 1,
        data: adopted,
        surfaceOp: 'append',
      },
    ];
  }
  const altered = { ...message, source: promptSource(randomUUID()) };
  return { session, queue, fence, message, journal, altered };
}

it('checks the original and native identities of a requeued prompt while verifying release receipts', () => {
  const { session, queue, fence, message, journal, altered } = requeuedPrompt();
  expect(() =>
    checkNativeReceipts(session, journal(message), SessionLogOffset(0)),
  ).not.toThrow();
  expect(() =>
    checkNativeReceipts(
      { ...session, receipts: [{ ...queue, nativeRequestId: randomUUID() }] },
      journal(message),
      SessionLogOffset(0),
    ),
  ).toThrow('native_history_receipt');
  const resumed = {
    ...queue,
    operation: 'resume',
    attemptId: randomUUID(),
  };
  expect(() =>
    checkNativeReceipts(
      { ...session, receipts: [resumed, fence] },
      journal(message),
      SessionLogOffset(0),
    ),
  ).not.toThrow();
  expect(() =>
    checkNativeReceipts(
      { ...session, receipts: [{ ...resumed, scopeId: randomUUID() }, fence] },
      journal(message),
      SessionLogOffset(0),
    ),
  ).toThrow('native_history_receipt');
  expect(() =>
    checkNativeReceipts(
      { ...session, receipts: [{ ...resumed, scopeId: null }, fence] },
      journal(message),
      SessionLogOffset(0),
    ),
  ).toThrow('native_history_resume_receipt');
  expect(() =>
    checkNativeReceipts(session, journal(altered), SessionLogOffset(0)),
  ).toThrow('native_history_principal');
  expect(() =>
    checkNativeReceipts(
      { ...session, receipts: [fence] },
      journal(altered),
      SessionLogOffset(0),
    ),
  ).toThrow('native_history_principal');
});

it.each(['succeeded', 'failed'])(
  'accepts readable own messages for a %s receipt and its finished fence',
  (queueState) => {
    const { session, queue, fence, journal, altered } = requeuedPrompt();
    const terminal = { ...queue, queueState, recoveryPending: false };
    const events = journal(altered);
    const changedSource = journal({
      ...altered,
      source: {
        kind: 'goal',
        goalId: GoalId(randomUUID()),
        revision: 1,
        round: 1,
      },
    });
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [terminal, fence] },
        events,
        SessionLogOffset(0),
      ),
    ).not.toThrow();
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [terminal, fence] },
        changedSource,
        SessionLogOffset(0),
      ),
    ).not.toThrow();
    expect(() =>
      checkNativeReceipts(session, changedSource, SessionLogOffset(0)),
    ).toThrow('native_history_principal');
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [terminal, fence] },
        events.slice(1).map((event) => ({ ...event, seq: SessionSeq(0) })),
        SessionLogOffset(0),
      ),
    ).not.toThrow();
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [{ ...terminal, fenceMatched: false }, fence] },
        events,
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_receipt');
  },
);

it.each(['prompt', 'schedule'])(
  'rejects a second %s task claiming a native prompt acceptance',
  (source) => {
    const { session, queue, journal, message } = requeuedPrompt();
    const terminal = {
      ...queue,
      queueState: 'succeeded',
      recoveryPending: false,
    };
    const other = {
      ...terminal,
      source,
      taskId: randomUUID(),
      requestId: randomUUID(),
    };
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [terminal, other] },
        journal(message),
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_receipt_conflict');
  },
);

it.each([
  'queued',
  'reserved',
  'dispatching',
  'running',
  'recovering',
  'uncertain',
  undefined,
])(
  'requires strict matches without a terminal queue state (%s)',
  (queueState) => {
    const { session, queue, journal, altered } = requeuedPrompt();
    expect(() =>
      checkNativeReceipts(
        {
          ...session,
          receipts: [{ ...queue, queueState, recoveryPending: false }],
        },
        journal(altered),
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_principal');
  },
);

it.each([true, null, undefined])(
  'requires strict matches when recovery is pending or unproven (%s)',
  (recoveryPending) => {
    const { session, queue, journal, altered } = requeuedPrompt();
    expect(() =>
      checkNativeReceipts(
        {
          ...session,
          receipts: [{ ...queue, queueState: 'succeeded', recoveryPending }],
        },
        journal(altered),
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_principal');
  },
);

it('requires the original native proof when PG has no committed acceptance', () => {
  const { session, queue, fence, journal, message, altered } = requeuedPrompt();
  const incomplete = {
    ...session,
    receipts: [
      {
        ...queue,
        queueState: 'succeeded',
        recoveryPending: false,
        acceptanceCommitted: false,
      },
      fence,
    ],
  };
  expect(() =>
    checkNativeReceipts(incomplete, journal(message), SessionLogOffset(0)),
  ).not.toThrow();
  expect(() =>
    checkNativeReceipts(incomplete, journal(altered), SessionLogOffset(0)),
  ).toThrow('native_history_principal');
});

it('checks a completed steer against PG and keeps its native proof while the target can recover', () => {
  const { session, queue, journal, message } = requeuedPrompt();
  const target = { ...queue, queueState: 'succeeded', recoveryPending: false };
  const taskId = randomUUID();
  const requestId = randomUUID();
  const scopeId = randomUUID();
  const id = randomUUID();
  const cursor = 2;
  const steer = {
    kind: 'steer',
    owner: queue.owner,
    taskId,
    requestId,
    scopeId,
    id,
    cursor,
    queueState: 'succeeded',
    recoveryPending: false,
    acceptanceCommitted: true,
    targetMessageId: message.id,
    steeredInto: { taskId: target.taskId, messageId: id, cursor },
    admittedSteers: [
      { taskId, requestId, scopeId, loginSessionId: randomUUID() },
    ],
  };
  const check = (receipts: unknown[]) =>
    checkNativeReceipts(
      { ...session, receipts },
      journal(message),
      SessionLogOffset(0),
    );
  expect(() => check([target, steer])).not.toThrow();
  expect(() => check([target, { ...steer, admittedSteers: [] }])).toThrow(
    'native_history_steer_receipt',
  );
  expect(() =>
    check([
      target,
      { ...steer, steeredInto: { ...steer.steeredInto, cursor: 3 } },
    ]),
  ).toThrow('native_history_steer_receipt');
  expect(() => check([{ ...target, recoveryPending: true }, steer])).toThrow(
    'native_history_steer_receipt',
  );
});

it('rejects a completed receipt if the readable journal has no own dialogue', () => {
  const { session, queue, journal, message } = requeuedPrompt();
  const terminal = {
    ...session,
    receipts: [{ ...queue, queueState: 'succeeded', recoveryPending: false }],
  };
  const title: SessionEvent = {
    type: 'session/title',
    seq: SessionSeq(0),
    time: 0,
    data: {
      title: 'Restored title',
      source: { kind: 'user' },
      messageSeqs: [],
    },
  };
  const incompleteJournals = [
    { events: [], inheritedEventCount: 0 },
    { events: journal(message), inheritedEventCount: 2 },
    { events: [title], inheritedEventCount: 0 },
  ];
  for (const { events, inheritedEventCount } of incompleteJournals) {
    expect(() =>
      checkNativeReceipts(
        terminal,
        events,
        SessionLogOffset(inheritedEventCount),
      ),
    ).toThrow('native_history_own_message');
  }
  expect(() =>
    checkNativeReceipts({ ...session, receipts: [] }, [], SessionLogOffset(0)),
  ).not.toThrow();
});
