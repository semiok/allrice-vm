import { randomUUID } from 'node:crypto';
import {
  encodeEmployeeFileMention,
  encodeReferenceShortId,
} from '@allrice/contracts';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type GenerateOptions,
  type ImageBlock,
} from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { expect, it, vi } from 'vitest';
import { projectOfflineAccountHistory } from './history-projection.js';
import { emptyMemoryDigest } from './memory-frames.js';
import { accountDisclosurePolicy, accountHistoryRecord } from './turn-facts.js';
import {
  brandMediaCompactionPolicy,
  projectedBrandRequests,
  readAccountToolDisclosure,
} from './tool-disclosure.js';

it.each([
  { receiptKind: 'legacy', hasDeliverable: false },
  { receiptKind: 'current', hasDeliverable: false },
  { receiptKind: 'unread', hasDeliverable: false },
  { receiptKind: 'current', hasDeliverable: true },
  { receiptKind: 'unread', hasDeliverable: true },
] as const)(
  'protects file citations beside an image under a $receiptKind receipt (deliverable: $hasDeliverable)',
  async ({ receiptKind, hasDeliverable }) => {
    const sessionId = SessionId(randomUUID());
    const route = { provider: 'fixture', model: 'model' };
    const callId = ToolCallId('material-lookup');
    const pin = {
      kind: 'link',
      url:
        'https://allricevm.bplabs.xyz/r/' +
        encodeReferenceShortId(randomUUID()),
    };
    const deliverable = hasDeliverable
      ? encodeEmployeeFileMention({
          threadId: randomUUID(),
          label: 'Fixture deliverable',
          pin: {
            kind: 'deliverable',
            objectId: randomUUID(),
            checksum: 'sha256:' + 'a'.repeat(64),
          },
        })
      : undefined;
    const current = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Continue the previous task.' }],
    });
    const opening = createUserMessage({
      source: { kind: 'user' },
      content: [
        {
          type: 'image',
          attachment: {
            attachmentId:
              'mixed-file-fixture' as ImageBlock['attachment']['attachmentId'],
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
        {
          type: 'text',
          text: deliverable ? [pin.url, deliverable].join('\n') : pin.url,
        },
      ],
    });
    const reply = createAssistantMessage({
      source: route,
      content: [
        { type: 'text', text: 'A reply that uses the original material.' },
        { type: 'tool-call', name: 'lookup', id: callId, arguments: '{}' },
      ],
    });
    const tool = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'An authorized paired result.' }],
      isError: false,
    });
    const reminder = createUserMessage({
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'lookup × 5',
      },
      content: [{ type: 'text', text: 'A reminder paired with this lookup.' }],
    });
    const independent = createAssistantMessage({
      source: route,
      content: [{ type: 'text', text: 'An independent reply.' }],
    });
    const receipt = {
      version: 1,
      sessionId,
      grant: null,
      human: true,
      replayed: false,
      history: [pin],
    };
    const events = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: opening },
      { type: 'step/start', seq: 2, data: { turn: 1, step: 1 } },
      {
        type: accountHistoryRecord,
        seq: 3,
        ignorable: true,
        data: {
          phase: 'assistant',
          anchor: 2,
          disclosurePolicy: accountDisclosurePolicy,
          modelMemoryDigest: emptyMemoryDigest,
          ...(receiptKind === 'legacy'
            ? { brandMediaGrant: receipt }
            : {
                currentMaterialHistory: {
                  sessionId,
                  history: receiptKind === 'unread' ? [] : [pin],
                },
              }),
        },
      },
      {
        type: 'assistant/message',
        seq: 4,
        data: { turn: 1, step: 1, message: reply },
      },
      {
        type: 'tool/result',
        seq: 5,
        data: { turn: 1, step: 1, message: tool },
      },
      { type: 'user/message', seq: 6, data: reminder },
      { type: 'turn/end', seq: 7, data: { turn: 1 } },
      { type: 'turn/start', seq: 8, data: { turn: 2 } },
      { type: 'step/start', seq: 9, data: { turn: 2, step: 1 } },
      {
        type: accountHistoryRecord,
        seq: 10,
        ignorable: true,
        data: {
          phase: 'assistant',
          anchor: 9,
          disclosurePolicy: accountDisclosurePolicy,
          modelMemoryDigest: emptyMemoryDigest,
        },
      },
      {
        type: 'assistant/message',
        seq: 11,
        data: { turn: 2, step: 1, message: independent },
      },
    ] as unknown as SessionEvent[];
    const request: GenerateOptions = {
      ...route,
      sessionId,
      messages: [opening, reply, tool, reminder, independent, current],
    };
    const reader = vi.fn(async () => [pin]);
    const signal = new AbortController().signal;
    const project = () =>
      projectOfflineAccountHistory({
        events,
        original: request,
        request,
        acceptsMemory: true,
        join: joinContextSections,
        reader,
        signal,
      });
    const authorized = await project();
    if (deliverable) {
      expect(authorized.request.messages).toEqual([
        opening,
        independent,
        current,
      ]);
      const disclosure = readAccountToolDisclosure(
        events,
        () => false,
        'brand-media',
        { sessionId, grant: null, readTool: 'fixture-read', dataTools: [] },
      );
      expect(disclosure.brandFrames.get(reply.id)?.history).toEqual([
        { kind: 'quote', encoded: deliverable },
        ...(receiptKind === 'current' ? [pin] : []),
      ]);
      expect(authorized).not.toHaveProperty('history');
      expect(reader).not.toHaveBeenCalled();
      return;
    }
    expect(authorized.request.messages).toEqual(request.messages);
    if (receiptKind === 'unread') {
      expect(authorized).not.toHaveProperty('history');
      expect(reader).not.toHaveBeenCalled();
      return;
    }
    expect(authorized).toMatchObject({ history: [pin] });
    expect(reader).toHaveBeenCalledExactlyOnceWith(sessionId, [pin], signal);
    reader.mockResolvedValueOnce([]);
    const revoked = await project();
    expect(revoked.request.messages).toEqual([opening, independent, current]);
    expect(revoked).not.toHaveProperty('history');
  },
);

it('records the offline material projection and accepts only proven native compaction checkpoints', async () => {
  const sessionId = SessionId(randomUUID());
  const original = createUserMessage({
    source: { kind: 'user' },
    content: [
      {
        type: 'text',
        text:
          'https://allricevm.bplabs.xyz/r/' +
          encodeReferenceShortId(randomUUID()),
      },
    ],
  });
  const frame: GenerateOptions = {
    provider: 'fixture',
    model: 'model',
    sessionId,
    purpose: 'compaction',
    messages: [original],
  };
  const start = [
    { type: 'user/message', seq: 0, data: original },
    { type: 'compaction/start', seq: 1, data: { compactionId: 'replacement' } },
  ];
  const project = (request: GenerateOptions, events: readonly unknown[]) =>
    projectOfflineAccountHistory({
      original: request,
      request,
      events: events as readonly SessionEvent[],
      acceptsMemory: false,
      join: joinContextSections,
      signal: new AbortController().signal,
    });
  expect(
    projectedBrandRequests.has((await project(frame, start)).request),
  ).toBe(true);

  const checkpoint = createUserMessage({
    source: {
      kind: 'compact-checkpoint',
      compactionId: CompactionId('replacement'),
    },
    content: [{ type: 'text', text: 'An authorized summary.' }],
  });
  const continuation = { ...frame, messages: [checkpoint] };
  const tail = [
    {
      type: 'compaction/summary',
      seq: 3,
      data: { compactionId: 'replacement', llmStreamCall: true },
    },
    {
      type: 'user/message',
      seq: 4,
      data: checkpoint,
      sourceEventSeqs: [1, 3, 0],
      surfaceOp: { op: 'replace' },
    },
  ];
  expect(
    (await project(continuation, [...start, ...tail])).request.messages,
  ).toEqual([]);
  const stamp = {
    type: accountHistoryRecord,
    seq: 2,
    ignorable: true,
    data: {
      phase: 'compaction',
      anchor: 1,
      protectedKinds: ['brand-media'],
      disclosurePolicy: accountDisclosurePolicy,
      brandMediaCompaction: brandMediaCompactionPolicy,
    },
  };
  expect(
    (await project(continuation, [...start, stamp, ...tail])).request.messages,
  ).toEqual([checkpoint]);
});
