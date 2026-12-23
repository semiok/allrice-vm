import { randomUUID } from 'node:crypto';
import {
  encodeEmployeeFileMention,
  encodeReferenceShortId,
  type DEntryModelDisclosureProof,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type GenerateOptions,
  type ImageBlock,
} from '@deepseek-ai/dsh-llm';
import { SessionId, type SessionSeq } from '@deepseek-ai/dsh-session';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SessionStore, {
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  createDetachedFixtureSession,
  createFixtureSession,
} from '../../../test/native-session.fixture.js';
import { historicalBrandReader } from './brand-media-wire.js';
import {
  hasRecordedBrandHistory,
  projectOfflineAccountHistory,
} from './history-projection.js';
import { emptyMemoryDigest } from './memory-frames.js';
import { installModelDisclosureHistory } from './model-disclosure.js';
import { accountDisclosurePolicy, accountHistoryRecord } from './turn-facts.js';
import {
  brandMediaCompactionPolicy,
  brandMediaHistoryLimit,
  projectedBrandRequests,
  readAccountToolDisclosure,
  readHistoryUserInputs,
} from './tool-disclosure.js';

it.each([
  { receiptKind: 'legacy', hasDeliverable: false },
  { receiptKind: 'legacy', hasDeliverable: true },
  { receiptKind: 'current', hasDeliverable: false },
  { receiptKind: 'unread', hasDeliverable: false },
  { receiptKind: 'current', hasDeliverable: true },
  { receiptKind: 'unread', hasDeliverable: true },
  { receiptKind: 'derived', hasDeliverable: true },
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
    const confirmed = [
      pin,
      ...(receiptKind === 'derived' && deliverable
        ? [
            {
              kind: 'quote' as const,
              encoded: deliverable,
              derived: true as const,
            },
          ]
        : []),
    ];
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
                  history: receiptKind === 'unread' ? [] : confirmed,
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
    const reader = vi.fn(async () => confirmed);
    const controller = new AbortController();
    const { signal } = controller;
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
    if (deliverable && receiptKind === 'legacy') {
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
        pin,
        { kind: 'quote', encoded: deliverable },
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
    expect(authorized).toMatchObject({
      history: expect.arrayContaining(confirmed),
    });
    expect(reader).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      expect.arrayContaining(confirmed),
      signal,
    );
    reader.mockResolvedValueOnce([]);
    const revoked = await project();
    expect(revoked.request.messages).toEqual([opening, independent, current]);
    expect(revoked).not.toHaveProperty('history');

    if (receiptKind === 'current') {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        reader.mockRejectedValueOnce(Error('fixture material reader timeout'));
        const unavailable = await project();
        expect(unavailable.request.messages).toEqual([
          opening,
          independent,
          current,
        ]);
        expect(unavailable).not.toHaveProperty('history');
        expect(warning).toHaveBeenCalledOnce();

        const cancelled = Error('fixture request cancelled');
        reader.mockImplementationOnce(async () => {
          controller.abort(cancelled);
          throw Error('fixture in-flight reader rejection');
        });
        await expect(project()).rejects.toBe(cancelled);
        expect(warning).toHaveBeenCalledOnce();
      } finally {
        warning.mockRestore();
      }
    }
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
  const memoryStamp = {
    ...stamp,
    data: { ...stamp.data, protectedKinds: ['personal-memory'] },
  };
  expect(
    (await project(continuation, [...start, memoryStamp, ...tail])).request
      .messages,
  ).toEqual([]);
  expect(
    (await project(continuation, [...start, stamp, ...tail])).request.messages,
  ).toEqual([checkpoint]);
});

function createHistoryJournal() {
  const events: unknown[] = [];
  const sessionId = SessionId(randomUUID());
  const route = { provider: 'fixture', model: 'model' };
  function append(type: string, data: unknown, options = {}) {
    const seq = events.length;
    events.push({ type, seq, data, ...options });
    return seq;
  }
  function reply(
    turn: number,
    step: number,
    text: string,
    proof?: Record<string, unknown>,
    callId?: ToolCallId,
  ) {
    const anchor = append('step/start', { turn, step });
    if (proof)
      append(
        accountHistoryRecord,
        {
          phase: 'assistant',
          anchor,
          disclosurePolicy: accountDisclosurePolicy,
          modelMemoryDigest: emptyMemoryDigest,
          ...proof,
        },
        { ignorable: true },
      );
    const message = createAssistantMessage({
      source: route,
      content: [
        { type: 'text', text },
        ...(callId
          ? [
              {
                type: 'tool-call' as const,
                name: 'lookup',
                id: callId,
                arguments: '{}',
              },
            ]
          : []),
      ],
    });
    const seq = append('assistant/message', { turn, step, message });
    const result = callId
      ? createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'A paired historical result.' }],
          isError: false,
        })
      : undefined;
    const resultSeq = result
      ? append('tool/result', { turn, step, message: result })
      : undefined;
    append('step/end', { turn, step });
    return { message, seq, result, resultSeq };
  }
  function compact(text: string, replaced: number[]) {
    const compactionId = CompactionId(randomUUID());
    const anchor = append('compaction/start', { compactionId });
    append(
      accountHistoryRecord,
      {
        phase: 'compaction',
        anchor,
        disclosurePolicy: accountDisclosurePolicy,
        protectedKinds: ['personal-memory'],
      },
      { ignorable: true },
    );
    const summary = append('compaction/summary', {
      compactionId,
      llmStreamCall: true,
    });
    const message = createUserMessage({
      source: { kind: 'compact-checkpoint', compactionId },
      content: [{ type: 'text', text }],
    });
    const seq = append('user/message', message, {
      sourceEventSeqs: [anchor, summary, ...replaced],
      surfaceOp: { op: 'replace' },
    });
    append('compaction/end', { compactionId });
    return { message, seq };
  }
  function project(messages: GenerateOptions['messages']) {
    const request: GenerateOptions = { ...route, sessionId, messages };
    return projectOfflineAccountHistory({
      original: request,
      request,
      events: events as readonly SessionEvent[],
      acceptsMemory: true,
      join: joinContextSections,
      signal: new AbortController().signal,
    });
  }
  return { sessionId, append, reply, compact, project };
}

it.each([
  { label: 'older policy', policy: 0, proof: {} },
  { label: 'older version', proof: { version: 0 } },
  { label: 'malformed history', proof: { history: 'invalid' } },
  {
    label: 'oversized history',
    proof: {
      history: Array.from({ length: brandMediaHistoryLimit + 1 }, () => ({
        kind: 'topic',
        id: randomUUID(),
        revision: 1,
      })),
    },
  },
  {
    label: 'unparseable locator with null grant',
    proof: { grant: null, history: [{}] },
  },
  {
    label: 'Brand source with null grant',
    proof: {
      grant: null,
      history: [{ kind: 'topic', id: randomUUID(), revision: 1 }],
    },
  },
  {
    label: 'replayed receipt without pins',
    proof: { grant: null, replayed: true },
    withPair: true,
  },
  {
    label: 'replayed receipt without a history field',
    proof: { grant: null, replayed: true },
    omitHistory: true,
    withPair: true,
  },
  {
    label: 'empty receipt missing the grant field',
    proof: {},
    omitGrant: true,
    withPair: true,
  },
  { label: 'valid historical text-only frame', proof: {} },
])(
  'withholds Brand history and dependent frames for $label',
  async ({ policy, proof, omitGrant, omitHistory, withPair }) => {
    const { sessionId, append, reply, compact, project } =
      createHistoryJournal();
    append('turn/start', { turn: 1 });
    const branded = reply(
      1,
      1,
      'Retained protected source.',
      {
        disclosurePolicy: policy ?? accountDisclosurePolicy,
        brandMediaGrant: {
          version: 1,
          sessionId,
          ...(!omitGrant && { grant: 'historical-binding' }),
          human: true,
          replayed: false,
          ...(!omitHistory && { history: [] }),
          ...proof,
        },
      },
      withPair ? ToolCallId('historical-lookup') : undefined,
    );
    const reminder = createUserMessage({
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'lookup × 5',
      },
      content: [{ type: 'text', text: 'Dependent historical reminder.' }],
    });
    const reminderSeq = append('user/message', reminder);
    const derivative = reply(1, 2, 'Dependent historical reply.');
    append('turn/end', { turn: 1 });
    const checkpoint = compact('Dependent historical summary.', [
      branded.seq,
      ...(branded.resultSeq === undefined ? [] : [branded.resultSeq]),
      reminderSeq,
      derivative.seq,
    ]);
    append('turn/start', { turn: 2 });
    const independent = reply(2, 1, 'A new reply after source isolation.', {
      protectedKinds: ['brand-media'],
      brandMediaGrant: {
        version: 1,
        sessionId,
        grant: null,
        human: true,
        replayed: false,
        history: [],
      },
    });
    const result = await project([
      branded.message,
      ...(branded.result ? [branded.result] : []),
      reminder,
      derivative.message,
      checkpoint.message,
      independent.message,
    ]);
    expect(result.request.messages).toEqual([independent.message]);
  },
);

it('preserves successive personal memory checkpoints when a later turn cites material', async () => {
  const { append, reply, compact, project } = createHistoryJournal();
  append('turn/start', { turn: 1 });
  const memory = reply(1, 1, 'An earlier personal memory frame.', {
    modelMemoryDigest: 'sha256:' + 'a'.repeat(64),
  });
  append('turn/end', { turn: 1 });
  const first = compact('Earlier authorized summary.', [memory.seq]);
  append('turn/start', { turn: 2 });
  const independent = reply(2, 1, 'A normal reply between compactions.', {});
  append('turn/end', { turn: 2 });
  const second = compact('Subsequent authorized summary.', [
    first.seq,
    independent.seq,
  ]);
  const retained = [first.message, independent.message, second.message];
  expect((await project(retained)).request.messages).toEqual(retained);

  const material = createUserMessage({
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
  append('turn/start', { turn: 3 });
  append('user/message', material);
  const continued = [...retained, material];
  expect((await project(continued)).request.messages).toEqual(continued);
});

it('shares immutable input parsing while keeping the Goal attachment rule and mutable inspections distinct', async () => {
  const session = await createDetachedFixtureSession(SessionId(randomUUID()));
  const url =
    'https://example.invalid/r/' + encodeReferenceShortId(randomUUID());
  session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: url },
        {
          type: 'image',
          attachment: {
            attachmentId:
              'mixed-fixture' as ImageBlock['attachment']['attachmentId'],
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      ],
    }),
    { surfaceOp: 'append' },
  );
  const frozen = session.snapshotEvents();
  const input = frozen[0];
  if (input?.type !== 'user/message') throw Error('Missing native input');
  expect(Object.isFrozen(frozen)).toBe(true);
  const first = readHistoryUserInputs(frozen)(input.data);
  expect(first.files(false)).toBeUndefined();
  const pins = first.files(true);
  expect(pins).toEqual([{ kind: 'link', url }]);
  expect(readHistoryUserInputs(frozen)(input.data).files(true)).toBe(pins);
  expect(first.files(false)).toBeUndefined();

  const copied = structuredClone(frozen) as SessionEvent[];
  const changed = copied[0];
  if (changed?.type !== 'user/message') throw Error('Missing copied input');
  expect(readHistoryUserInputs(copied)(changed.data).files(true)).toEqual(pins);
  const block = changed.data.content[0];
  if (block?.type !== 'text') throw Error('Missing copied text');
  block.text = 'Ordinary input';
  expect(readHistoryUserInputs(copied)(changed.data).files(true)).toEqual([]);
  expect(hasRecordedBrandHistory(copied)).toBe(false);
  copied[0] = session.append('tool/call', {
    turn: 1,
    step: 1,
    name: historicalBrandReader,
    callId: ToolCallId('brand-reader'),
    arguments: '{}',
  });
  expect(hasRecordedBrandHistory(copied)).toBe(true);
  expect(hasRecordedBrandHistory(frozen)).toBe(false);
});

async function disclosureJournal() {
  const ctx = new Context();
  onTestFinished(() => ctx.fiber.dispose());
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(SessionProjections).await();
  const session = await createFixtureSession(ctx, SessionId(randomUUID()));
  const history = installModelDisclosureHistory(ctx, z, {
    appendPluginRecord,
    pluginRecordOf,
  });
  const read = (frame: unknown) =>
    history.read(session.id, frame, new AbortController().signal);
  return { session, read };
}

it('keeps the ordered browser proof bytes on overlapping multi-turn sources', async () => {
  const { session, read } = await disclosureJournal();
  const epoch = randomUUID();
  const subject = randomUUID();
  const anotherSubject = randomUUID();
  const report = { runId: randomUUID(), memberIds: [subject] };
  const otherReport = { runId: randomUUID(), memberIds: [anotherSubject] };
  const firstFile = randomUUID();
  const secondFile = randomUUID();
  const a = { kind: 'link' as const, url: 'https://example.invalid/r/a' };
  const b = { kind: 'link' as const, url: 'https://example.invalid/r/b' };
  const brand = {
    rootNativeSessionId: session.id,
    grant: 'sha256:' + 'a'.repeat(64),
  };
  const one = { kind: 'quote' as const, encoded: 'one' };
  const two = { kind: 'quote' as const, encoded: 'two' };
  let turn = 0;
  function stepResult(
    proof?: DEntryModelDisclosureProof,
    sourceEventSeqs?: SessionSeq[],
  ) {
    turn++;
    session.append('turn/start', { turn });
    const start = session.append('step/start', { turn, step: 1 });
    if (proof)
      appendPluginRecord(session, 'plugin:allrice/model-disclosure', {
        kind: 'assistant',
        anchor: start.seq,
        proof,
      });
    const callId = ToolCallId('lookup-' + turn);
    session.append(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          source: { model: 'local', provider: 'fixture' },
          content: [
            { type: 'tool-call', name: 'lookup', id: callId, arguments: '{}' },
          ],
        }),
      },
      { surfaceOp: 'append' },
    );
    session.append('tool/call', {
      turn,
      step: 1,
      callId,
      name: 'lookup',
      arguments: '{}',
    });
    const result = session.append(
      'tool/result',
      {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'Retained result' }],
          isError: false,
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs },
    );
    session.append('step/end', { turn, step: 1 });
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    return result;
  }
  const first = stepResult({
    teamGrantEpoch: epoch,
    teamHistorySubjects: [subject, subject],
    teamHistoryReturns: [report],
    returnFileProofIds: [firstFile],
    materialHistory: [a, a],
    brandMedia: { ...brand, sources: [one] },
  });
  const second = stepResult(
    {
      teamGrantEpoch: epoch,
      teamHistorySubjects: [anotherSubject, subject],
      teamHistoryReturns: [otherReport, report],
      returnFileProofIds: [secondFile, firstFile],
      materialHistory: [b, a],
      brandMedia: { ...brand, sources: [two, one] },
    },
    [first.seq],
  );
  const overlap = stepResult(undefined, [second.seq, first.seq]);
  const conflict = stepResult({ teamGrantEpoch: randomUUID() }, [overlap.seq]);
  const tooMany = stepResult(
    {
      materialHistory: Array.from({ length: 256 }, (_, i) => ({
        kind: 'link',
        url: 'https://example.invalid/over-limit/' + i,
      })),
    },
    [overlap.seq],
  );
  const inheritedConflict = stepResult(undefined, [second.seq, conflict.seq]);
  const shown = [first, second, overlap, conflict, tooMany, inheritedConflict];
  const frame = {
    type: 'snapshot',
    cursor: session.seq - 1,
    records: shown.map((event) => ({ event })),
  };
  const expected = {
    sourceNativeSessionId: session.id,
    proofs: [
      {
        teamGrantEpoch: epoch,
        teamHistorySubjects: [subject],
        teamHistoryReturns: [report],
        returnFileProofIds: [firstFile],
        materialHistory: [a],
        brandMedia: { ...brand, sources: [one] },
      },
      {
        teamGrantEpoch: epoch,
        teamHistorySubjects: [subject, anotherSubject],
        teamHistoryReturns: [report, otherReport],
        returnFileProofIds: [firstFile, secondFile],
        materialHistory: [a, b],
        brandMedia: { ...brand, sources: [one, two] },
      },
      { unconfirmed: true },
    ],
    records: shown.map(({ seq }, i) => [seq, [0, 1, 1, 2, 2, 2][i]]),
  };
  expect(JSON.stringify(await read(frame))).toBe(JSON.stringify(expected));
  expect(JSON.stringify(await read(frame))).toBe(JSON.stringify(expected));
});

it('reconstructs an old native page before its later relay proof even after reading the full index', async () => {
  const { session, read } = await disclosureJournal();
  const message = createUserMessage({
    source: {
      kind: 'agent-message',
      form: 'relay',
      senderSessionId: SessionId('sending-session'),
    },
    content: [{ type: 'text', text: 'A retained relay' }],
  });
  const splice = session.append('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    removedCount: 0,
    inserted: [message],
  });
  const page = {
    cursor: splice.seq,
    hasMore: false,
    records: session.snapshotEvents().map((event) => ({ event })),
  };
  const original = await read(page);
  expect(original?.proofs).toEqual([{ unconfirmed: true }]);
  const file = randomUUID();
  appendPluginRecord(session, accountHistoryRecord, {
    phase: 'relay',
    anchor: splice.seq,
    messageId: message.id,
    claims: { subagentEpoch: randomUUID() },
    modelDisclosure: { returnFileProofIds: [file] },
  });
  const latest = await read({
    ...page,
    cursor: session.seq - 1,
    records: session.snapshotEvents().map((event) => ({ event })),
  });
  expect(latest?.proofs[0]?.returnFileProofIds).toEqual([file]);
  expect(JSON.stringify(await read(page))).toBe(JSON.stringify(original));
  expect(JSON.stringify(await read(page))).toBe(JSON.stringify(original));
});
