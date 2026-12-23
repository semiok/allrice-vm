import { randomUUID } from 'node:crypto';
import { GoalId } from '@deepseek-ai/dsh-goal';
import {
  createAssistantMessage,
  createUserMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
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
    acceptanceConflict: false,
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
  const inbox = {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(0),
    time: 0,
    data: { target: 'next-turn', start: 0, inserted: [message] },
  } satisfies SessionEvent;
  function journal(adopted: UserMessage): SessionEvent[] {
    return [
      inbox,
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
  return { session, queue, fence, message, journal, altered, inbox };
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
        { ...session, receipts: [terminal, { ...fence, cursor: 0 }] },
        events.slice(1).map((event) => ({ ...event, seq: SessionSeq(0) })),
        SessionLogOffset(0),
      ),
    ).not.toThrow();
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [terminal, { ...fence, cursor: 2 }] },
        events,
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_own_message');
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
  'rejects a PG ownership conflict for a %s receipt',
  (source) => {
    const { session, queue, journal, message } = requeuedPrompt();
    const conflicting = {
      ...queue,
      source,
      queueState: 'succeeded',
      recoveryPending: false,
      acceptanceConflict: true,
    };
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [conflicting] },
        journal(message),
        SessionLogOffset(0),
      ),
    ).toThrow('native_history_receipt_conflict');
  },
);

it.each(['queue', 'steer'])(
  'rejects a %s receipt that claims a Goal round message',
  (kind) => {
    const { session, queue } = requeuedPrompt();
    const goalId = GoalId(randomUUID());
    const executionId = randomUUID();
    const message = createUserMessage({
      content: [{ type: 'text', text: 'Second Goal round' }],
      source: { kind: 'goal', goalId, revision: 1, round: 2 },
    });
    const goal = {
      kind: 'goal',
      owner: queue.owner,
      executionId,
      round: {
        goalId,
        revision: 1,
        round: 2,
        scope: {
          host: {
            organizationId: session.organizationId,
            personId: session.personId,
            vmId: session.vmId,
            instanceId: randomUUID(),
            leaseEpoch: 1,
            generation: randomUUID(),
          },
          nativeSessionId: session.nativeSessionId,
          employeeInstanceId: session.employeeInstanceId,
          loginSessionId: randomUUID(),
          executionId,
          attemptId: randomUUID(),
        },
        messageId: message.id,
        cursor: 1,
        nativeTurn: 2,
        nativeTurnStartSequence: 0,
        receiptId: randomUUID(),
        runId: randomUUID(),
      },
    };
    const events: SessionEvent[] = [
      {
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 0,
        data: { turn: 2 },
      },
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: 1,
        data: message,
        surfaceOp: 'append',
      },
    ];
    const claimed = {
      ...queue,
      kind,
      id: message.id,
      cursor: 1,
      queueState: 'succeeded',
      recoveryPending: false,
      steeredInto: null,
      admittedSteers: [],
      targetMessageId: null,
    };
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [goal] },
        events,
        SessionLogOffset(0),
      ),
    ).not.toThrow();
    expect(() =>
      checkNativeReceipts(
        { ...session, receipts: [claimed, goal] },
        events,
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
  const { session, queue, journal, message, inbox } = requeuedPrompt();
  const target = { ...queue, queueState: 'succeeded', recoveryPending: false };
  const taskId = randomUUID();
  const requestId = randomUUID();
  const scopeId = randomUUID();
  const steered = createUserMessage({
    content: [{ type: 'text', text: 'Steered input' }],
    source: { kind: 'user', rpcId: requestId },
  });
  const id = steered.id;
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
    acceptanceConflict: false,
    targetMessageId: message.id,
    steeredInto: { taskId: target.taskId, messageId: id, cursor },
    admittedSteers: [
      { taskId, requestId, scopeId, loginSessionId: randomUUID() },
    ],
  };
  const steerInbox: SessionEvent = {
    ...inbox,
    seq: SessionSeq(cursor),
    data: { target: 'next-step', start: 0, inserted: [steered] },
  };
  const adoptedSteer: SessionEvent = {
    type: 'user/message',
    seq: SessionSeq(cursor + 1),
    time: cursor + 1,
    data: steered,
    surfaceOp: 'append',
  };
  const check = (
    receipts: unknown[],
    events = [...journal(message), steerInbox, adoptedSteer],
  ) =>
    checkNativeReceipts({ ...session, receipts }, events, SessionLogOffset(0));
  expect(() => check([target, steer])).not.toThrow();
  expect(() =>
    check([target, steer], [...journal(message), steerInbox]),
  ).toThrow('native_history_own_message');
  expect(() =>
    check([steer, target], [...journal(steered), steerInbox, adoptedSteer]),
  ).toThrow('native_history_own_message');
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
  const earlySteerInbox: SessionEvent = {
    ...inbox,
    seq: SessionSeq(1),
    data: { target: 'next-step', start: 0, inserted: [steered] },
  };
  const earlySteer = {
    ...steer,
    cursor: 1,
    steeredInto: { ...steer.steeredInto, cursor: 1 },
  };
  const failed = { ...target, queueState: 'failed' };
  expect(() =>
    check([failed, earlySteer], [inbox, earlySteerInbox]),
  ).not.toThrow();
  expect(() => check([failed, earlySteer], [inbox])).toThrow(
    'native_history_own_message',
  );
  expect(() => check([target, earlySteer], [inbox, earlySteerInbox])).toThrow(
    'native_history_own_message',
  );
});

it.each(['succeeded', 'failed', 'cancelled'])(
  'requires the second %s receipt to have its own witness after an earlier success',
  (queueState) => {
    const { session, queue, inbox, message, altered } = requeuedPrompt();
    const first = { ...queue, queueState: 'succeeded', recoveryPending: false };
    const later = createUserMessage({
      content: altered.content,
      source: altered.source,
    });
    const second = {
      ...first,
      taskId: randomUUID(),
      id: later.id,
      cursor: 4,
      queueState,
    };
    const firstTurn: SessionEvent[] = [
      inbox,
      { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 2,
        data: message,
        surfaceOp: 'append',
      },
      {
        type: 'turn/end',
        seq: SessionSeq(3),
        time: 3,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ];
    const secondInbox: SessionEvent = {
      ...inbox,
      seq: SessionSeq(4),
      data: {
        ...inbox.data,
        inserted: [later],
      },
    };
    const check = (events: SessionEvent[]) =>
      checkNativeReceipts(
        { ...session, receipts: [first, second] },
        events,
        SessionLogOffset(0),
      );
    expect(() => check(firstTurn)).toThrow('native_history_own_message');
    expect(() =>
      check([...firstTurn, { ...inbox, seq: SessionSeq(4) }]),
    ).toThrow('native_history_own_message');
    if (queueState === 'succeeded') {
      expect(() => check([...firstTurn, secondInbox])).toThrow(
        'native_history_own_message',
      );
      const entered: SessionEvent[] = [
        ...firstTurn,
        {
          type: 'turn/start',
          seq: SessionSeq(4),
          time: 4,
          data: { turn: 2 },
        },
        {
          type: 'user/message',
          seq: SessionSeq(5),
          time: 5,
          data: later,
          surfaceOp: 'append',
        },
      ];
      expect(() => check(entered)).toThrow('native_history_own_message');
      const previousTurn = { turn: 1, step: 1 };
      const frame = { seq: SessionSeq(6), time: 6 };
      const unrelatedProgress: SessionEvent[] = [
        { ...frame, type: 'step/start', data: previousTurn },
        { ...frame, type: 'step/end', data: previousTurn },
        {
          ...frame,
          type: 'assistant/message',
          surfaceOp: 'append',
          data: {
            ...previousTurn,
            message: createAssistantMessage({
              content: [{ type: 'text', text: 'Another turn answered' }],
              source: { provider: 'fixture', model: 'fixture' },
            }),
            stream: [],
          },
        },
        {
          ...frame,
          type: 'turn/end',
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ];
      for (const progress of unrelatedProgress) {
        expect(() => check([...entered, progress])).toThrow(
          'native_history_own_message',
        );
      }
      expect(() =>
        check([
          ...entered,
          {
            type: 'turn/end',
            seq: SessionSeq(6),
            time: 6,
            data: { turn: 2, reason: { kind: 'completed' } },
          },
        ]),
      ).not.toThrow();
    } else expect(() => check([...firstTurn, secondInbox])).not.toThrow();
  },
);

it.each(['succeeded', 'failed', 'cancelled'])(
  'requires own dialogue or a matching pre-turn acceptance for a %s receipt',
  (queueState) => {
    const { session, queue, fence, journal, message, inbox } = requeuedPrompt();
    const terminal = {
      ...session,
      receipts: [
        { ...queue, queueState, recoveryPending: false },
        { ...fence, cursor: 0 },
      ],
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
    const advisory: SessionEvent = {
      type: 'user/message',
      seq: SessionSeq(0),
      time: 0,
      surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: 'Runtime context' }],
        source: { kind: 'runtime-context' },
      }),
    };
    const unrelated: SessionEvent = {
      ...inbox,
      data: { ...inbox.data, inserted: [advisory.data] },
    };
    const incompleteJournals = [
      { events: [], inheritedEventCount: 0 },
      { events: journal(message), inheritedEventCount: 2 },
      { events: [title], inheritedEventCount: 0 },
      { events: [advisory], inheritedEventCount: 0 },
      { events: [unrelated], inheritedEventCount: 0 },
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
    const accepted: SessionEvent = {
      ...inbox,
      data: { ...inbox.data, inserted: [{ ...advisory.data, id: message.id }] },
    };
    const checkAcceptance = () =>
      checkNativeReceipts(terminal, [accepted], SessionLogOffset(0));
    if (queueState === 'succeeded')
      expect(checkAcceptance).toThrow('native_history_own_message');
    else expect(checkAcceptance).not.toThrow();
  },
);

it('accepts an empty journal without PG receipts', () => {
  const { session } = requeuedPrompt();
  expect(() =>
    checkNativeReceipts({ ...session, receipts: [] }, [], SessionLogOffset(0)),
  ).not.toThrow();
});
