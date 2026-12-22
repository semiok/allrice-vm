import { randomUUID } from 'node:crypto';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import { expect, it } from 'vitest';
import { checkNativeReceipts } from './dsh-native-release-check.js';

it('checks the original and native identities of a requeued prompt while verifying release receipts', () => {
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
  const session = {
    ...owner,
    vmId: randomUUID(),
    nativeSessionId: randomUUID(),
    parentNativeSessionId: null,
    receipts: [
      {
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
      },
      {
        kind: 'fence',
        owner,
        id: message.id,
        cursor: 1,
        executionId: randomUUID(),
        hostGeneration: randomUUID(),
      },
    ],
  };
  function journal(adopted: typeof message): SessionEvent[] {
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
  expect(() =>
    checkNativeReceipts(session, journal(message), SessionLogOffset(0)),
  ).not.toThrow();
  const [queue, fence] = session.receipts;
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
  const altered = { ...message, source: { ...source, rpcId: randomUUID() } };
  altered.source.principal = {
    ...source.principal,
    requeuedPrompt: { requestId, nativeRequestId: altered.source.rpcId },
  };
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
