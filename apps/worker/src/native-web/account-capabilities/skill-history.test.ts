import {
  accountDraftSkillRevisionPrefix,
  encodeEmployeeFileMention,
} from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { Context } from '@deepseek-ai/cordis';
import SkillRegistry, { renderSkillContent } from '@deepseek-ai/dsh-skill';
import {
  installPrincipalSkillProvider,
  PrincipalSkillClient,
} from '../../../../../packages/d-entry-principal/src/skill-provider.js';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createDetachedFixtureSession } from '../../../test/native-session.fixture.js';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import * as NativeSkillTool from '@deepseek-ai/dsh-tool-skill';
import { GoalId } from '@deepseek-ai/dsh-goal';
import { expect, it, vi } from 'vitest';
import {
  accountDraftSkillRevision,
  hasDraftSkillInvocations,
  needsLiveSkillProof,
  projectSkillHistory,
  readSkillHistory,
  returnFileHistoryPrefix,
  skillContentDigest,
  skillHistoryRecord,
  skillHistorySource,
  skillScheduleCatalogDigest,
} from './skill-history.js';
import { installSkillLoadGuard } from './skill-load.js';
import { accountEmployeeToolUnavailable } from './native-proof.js';
import { redactAccountToolDenials } from './tool-disclosure.js';

it('uses the browser contract prefix for standalone Guest skill evidence', () => {
  const revision = accountDraftSkillRevision('revision-a');
  expect(revision.slice(0, -64)).toBe(accountDraftSkillRevisionPrefix);
  expect(revision.slice(-64)).toMatch(/^[a-f0-9]{64}$/);
});

it('requires the actual versioned skill injection after the admitted human prompt', () => {
  const prompt = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: '/office 核对文档。' }],
  });
  const instruction = createUserMessage({
    source: { kind: 'user' },
    content: [
      {
        type: 'text',
        text: renderSkillContent({
          name: 'office',
          provider: 'allrice',
          resourceBase: {
            kind: 'opaque',
            description: 'AllRice instruction-only Skill',
          },
          content: 'Check headings.',
        }),
      },
    ],
  });
  const injected = {
    ...instruction,
    source: {
      kind: 'skill-invocation' as const,
      name: 'office',
      form: 'instructions' as const,
      allriceSkillRevision: 'revision-a',
    },
  };
  const expected = [{ name: 'office', revision: 'revision-a' }];
  expect(
    hasDraftSkillInvocations([prompt, injected], prompt.id!, expected),
  ).toBe(true);
  expect(
    hasDraftSkillInvocations([prompt, injected], prompt.id!, [
      { name: 'office', revision: accountDraftSkillRevision('revision-a') },
    ]),
  ).toBe(true);
  expect(
    hasDraftSkillInvocations([prompt, injected], prompt.id!, [
      { name: 'office', revision: accountDraftSkillRevision('revision-b') },
    ]),
  ).toBe(false);
  expect(hasDraftSkillInvocations([prompt], prompt.id!, expected)).toBe(false);
  expect(
    hasDraftSkillInvocations([injected, prompt], prompt.id!, expected),
  ).toBe(false);
  expect(
    hasDraftSkillInvocations([prompt, injected], prompt.id!, [
      { ...expected[0]!, revision: 'revision-b' },
    ]),
  ).toBe(false);
});

it('redacts confirmed Team return arguments and their detailed repeat reminders', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('return-denial-history'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const tool = 'mcp__allrice__vocational_workspace_document_read';
  const callId = ToolCallId('return-denied-read');
  const args = JSON.stringify({ objectId: randomUUID() });
  const correction = '请使用本任务已授权的文件。';
  const reply = createAssistantMessage({
    source: model,
    content: [{ type: 'tool-call', id: callId, name: tool, arguments: args }],
  });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const assistant = session.append(
    'assistant/message',
    { message: reply, turn: 1, step: 1, stream: [] },
    { surfaceOp: 'append' },
  );
  const call = session.append('tool/call', {
    turn: 1,
    step: 1,
    name: tool,
    callId,
    arguments: args,
  });
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'tool-denial',
    assistantSeq: assistant.seq,
    callSeq: call.seq,
    feedback: correction,
  });
  const result = createToolResultMessage({
    callId,
    isError: true,
    content: [{ type: 'text', text: correction }],
  });
  session.append(
    'tool/result',
    { message: result, turn: 1, step: 1 },
    { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
  );
  const reminders = [5, 8].map((count) => {
    const message = createUserMessage({
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: tool + ' × ' + count,
      },
      content: [{ type: 'text', text: 'Repeated arguments ' + args }],
    });
    session.append('user/message', message, { surfaceOp: 'append' });
    return message;
  });
  const request = { ...model, messages: [reply, result, ...reminders] };
  const accept = vi.fn();
  const events = session.snapshotEvents();
  const legacy = 'Error: ' + accountEmployeeToolUnavailable;
  expect(
    redactAccountToolDenials(request, events, legacy, {
      replies: new Set([reply.id]),
      accept,
    }).messages,
  ).toEqual([]);
  expect(accept).toHaveBeenCalledExactlyOnceWith([correction]);
  expect(redactAccountToolDenials(request, events, legacy).messages).toEqual(
    [],
  );
});

it.each([
  'mcp__allrice__vocational_workspace_document_read',
  'mcp__allrice__vocational_workspace_export_create',
])(
  'crops the withdrawn file provenance of %s while the skill stays enabled',
  async (tool) => {
    const session = await createDetachedFixtureSession(
      SessionId('return-document-history'),
    );
    const model = { provider: 'fixture', model: 'local' };
    const notice = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Team return notice' }],
    });
    const callId = ToolCallId('return-read');
    const args = JSON.stringify({ objectId: randomUUID() });
    const call = createAssistantMessage({
      source: model,
      content: [{ type: 'tool-call', id: callId, name: tool, arguments: args }],
    });
    const result = createToolResultMessage({
      callId,
      isError: false,
      content: [{ type: 'text', text: 'protected document marker' }],
    });
    const derived = createAssistantMessage({
      source: model,
      content: [{ type: 'text', text: 'derived document marker' }],
    });
    const name = 'office';
    const revision = 'sha256:' + '1'.repeat(64);
    const file = randomUUID();
    const skill = skillHistorySource(name, revision, 'model');
    const fileSource = returnFileHistoryPrefix + file;
    session.append('turn/start', { turn: 1 });
    session.append('user/message', notice, { surfaceOp: 'append' });
    session.append('step/start', { turn: 1, step: 1 });
    const first = session.append(
      'assistant/message',
      { message: call, turn: 1, step: 1, stream: [] },
      { surfaceOp: 'append' },
    );
    const executed = session.append('tool/call', {
      turn: 1,
      step: 1,
      name: tool,
      callId,
      arguments: args,
    });
    appendPluginRecord(session, skillHistoryRecord, {
      version: 1,
      phase: 'resource',
      callId,
      name,
      revision,
      digest: skillContentDigest(result.content),
      returnFileProofId: file,
    });
    session.append(
      'tool/result',
      { message: result, turn: 1, step: 1 },
      {
        surfaceOp: 'append',
        sourceEventSeqs: [executed.seq],
      },
    );
    session.append('step/end', { turn: 1, step: 1 });
    const next = session.append('step/start', { turn: 1, step: 2 });
    appendPluginRecord(session, skillHistoryRecord, {
      version: 1,
      phase: 'assistant',
      anchor: next.seq,
      sources: [skill, fileSource],
    });
    const last = session.append(
      'assistant/message',
      { message: derived, turn: 1, step: 2, stream: [] },
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn: 1, step: 2 });
    const history = () =>
      readSkillHistory(session.snapshotEvents(), session.id);
    const request = { ...model, messages: [notice, call, result, derived] };
    expect(
      projectSkillHistory(
        request,
        history(),
        new Set([skill, fileSource]),
        undefined,
      ).request.messages,
    ).toEqual(request.messages);
    expect(
      projectSkillHistory(request, history(), new Set([skill]), undefined)
        .request.messages,
    ).toEqual([notice]);

    const compactionId = CompactionId('return-document-compaction');
    const started = session.append('compaction/start', {
      compactionId,
      turn: 1,
    });
    const compact = { ...request, purpose: 'compaction' as const };
    projectSkillHistory(
      compact,
      history(),
      new Set([skill, fileSource]),
      (proof) => appendPluginRecord(session, skillHistoryRecord, proof),
    );
    const checkpoint = createUserMessage({
      source: { kind: 'compact-checkpoint', compactionId },
      content: [{ type: 'text', text: 'compacted document marker' }],
    });
    const shadowed = session.surface.nodes.slice(1);
    const summarized = session.append('compaction/summary', {
      compactionId,
      summary: [...checkpoint.content],
      rawOutput: [...checkpoint.content],
      llmStreamCall: true,
      shadowedRange: { start: first.seq, end: last.seq },
      shadowedSeqs: [...shadowed],
      shadowedTokenCount: 1,
      ...model,
    });
    session.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: last.seq },
      sourceEventSeqs: [started.seq, summarized.seq, ...shadowed],
    });
    session.append('compaction/end', { compactionId, turn: 1 });
    const compacted = { ...request, messages: [notice, checkpoint] };
    expect(
      projectSkillHistory(
        compacted,
        history(),
        new Set([skill, fileSource]),
        undefined,
      ).request.messages,
    ).toEqual(compacted.messages);
    expect(
      projectSkillHistory(compacted, history(), new Set([skill]), undefined)
        .request.messages,
    ).toEqual([notice]);
  },
);

it.each([false, true])(
  'reuses snapshot lineage but rechecks projection and file locator visibility (%s)',
  async (withLocator) => {
    const session = await createDetachedFixtureSession(
      SessionId('snapshot-reuse-fixture'),
    );
    const model = { provider: 'fixture', model: 'local' };
    const name = 'verified-skill';
    const revision = 'sha256:' + 'a'.repeat(64);
    const pin = skillHistorySource(name, revision, 'model');
    const callId = ToolCallId('load-verified-skill');
    const args = JSON.stringify({ name });
    const call = createAssistantMessage({
      source: model,
      content: [
        { type: 'tool-call', name: 'skill', id: callId, arguments: args },
      ],
    });
    const locator = withLocator
      ? encodeEmployeeFileMention({
          threadId: randomUUID(),
          label: 'Fixture material',
          pin: {
            kind: 'material',
            sourceId: randomUUID(),
            revisionId: randomUUID(),
            revision: 1,
            checksum: 'sha256:' + 'b'.repeat(64),
          },
        })
      : '';
    const body = createToolResultMessage({
      callId,
      isError: false,
      content: [
        {
          type: 'text',
          text: `<skill_content name="${name}">
<skill_resources>
Resources for this skill: AllRice instruction-only Skill
Private instructions ${locator}`,
        },
      ],
    });
    const request = { ...model, sessionId: session.id, messages: [call, body] };
    const clean = { ...request, messages: [] };
    const empty = readSkillHistory(session.snapshotEvents(), session.id);
    expect(
      projectSkillHistory(clean, empty, new Set(), undefined).request,
    ).toBe(clean);
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append(
      'assistant/message',
      {
        message: call,
        turn: 1,
        step: 1,
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    const executed = session.append('tool/call', {
      turn: 1,
      step: 1,
      name: 'skill',
      callId,
      arguments: args,
    });
    appendPluginRecord(session, skillHistoryRecord, {
      version: 1,
      phase: 'load',
      callId,
      name,
      revision,
      digest: skillContentDigest(body.content),
    });
    const result = session.append(
      'tool/result',
      { turn: 1, step: 1, message: body },
      {
        surfaceOp: 'append',
        sourceEventSeqs: [executed.seq],
      },
    );

    const snapshot = session.snapshotEvents();
    const history = readSkillHistory(snapshot, session.id);
    const allowed = new Set([pin]);
    const projected = projectSkillHistory(request, history, allowed, undefined);
    expect(projected.request).toBe(request);
    if (withLocator) expect(projected.skillLoads.size).toBe(0);
    else
      expect(projected.skillLoads.get(body.id)).toMatchObject({
        assistantId: call.id,
        callId,
        name,
        revision,
        digest: skillContentDigest(body.content),
      });
    expect(readSkillHistory(session.snapshotEvents(), session.id)).toBe(
      history,
    );
    expect(
      projectSkillHistory(request, history, new Set(), undefined),
    ).toMatchObject({
      request: { messages: [] },
      skillLoads: new Map(),
    });
    expect(
      projectSkillHistory(
        { ...request, messages: [body] },
        history,
        allowed,
        undefined,
      ),
    ).toMatchObject({ request: { messages: [] }, skillLoads: new Map() });
    const pruned = {
      ...body,
      content: [{ type: 'text' as const, text: 'pruned' }],
    };
    session.append(
      'tool/result',
      { ...result.data, message: pruned },
      {
        surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq },
        sourceEventSeqs: [result.seq],
      },
    );
    const rebuilt = readSkillHistory(session.snapshotEvents(), session.id);
    expect(rebuilt).not.toBe(history);
    expect(readSkillHistory(snapshot, session.id)).toBe(history);
    const afterPrune = { ...request, messages: [call, pruned] };
    expect(
      projectSkillHistory(afterPrune, rebuilt, allowed, undefined),
    ).toMatchObject({
      request: afterPrune,
      skillLoads: new Map(),
    });
    expect(
      projectSkillHistory(afterPrune, rebuilt, new Set(), undefined).request
        .messages,
    ).toEqual([]);
  },
);

it('preserves native catalog denials and sanitizes exact argument errors', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('catalog-denial-fixture'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const denial = 'Error: ' + accountEmployeeToolUnavailable;
  const messages = [
    { text: denial },
    { text: denial + ' protected catalog value' },
    {
      text: 'Error: invalid arguments: protected argument',
      linked: true,
      typed: true,
    },
    { text: 'Unlinked argument error', typed: true },
    { text: 'Different failure with INVALID_ARGS', linked: true },
  ].flatMap(({ text, linked, typed }, index) => {
    const turn = index + 1;
    const callId = ToolCallId('catalog-denial-' + turn);
    const rawArgs = '{"scope":"unsupported"}';
    const call = createAssistantMessage({
      source: model,
      content: [
        {
          type: 'tool-call',
          id: callId,
          name: 'list_agents',
          arguments: rawArgs,
        },
      ],
    });
    const result = createToolResultMessage({
      callId,
      isError: true,
      content: [{ type: 'text', text }],
    });
    session.append('turn/start', { turn });
    const step = session.append('step/start', { turn, step: 1 });
    appendPluginRecord(session, skillHistoryRecord, {
      version: 1,
      phase: 'assistant',
      anchor: step.seq,
      sources: [],
    });
    session.append(
      'assistant/message',
      { message: call, turn, step: 1, stream: [] },
      { surfaceOp: 'append' },
    );
    const executed = session.append('tool/call', {
      name: 'list_agents',
      turn,
      step: 1,
      callId,
      arguments: rawArgs,
    });
    session.append(
      'tool/result',
      {
        message: result,
        turn,
        step: 1,
        ...(index > 1 && {
          error: {
            name: typed ? 'ToolArgsError' : 'Error',
            code: 'INVALID_ARGS',
          },
        }),
      },
      {
        surfaceOp: 'append',
        ...(linked && { sourceEventSeqs: [executed.seq] }),
      },
    );
    session.append('step/end', { turn, step: 1 });
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    return [call, result];
  });
  const history = readSkillHistory(session.snapshotEvents());
  const projected = projectSkillHistory(
    { ...model, messages },
    history,
    new Set(),
    undefined,
  );
  expect(projected.request.messages).toEqual([
    ...messages.slice(0, 2),
    messages[4],
    {
      ...messages[5],
      content: [
        {
          type: 'text',
          text: '参数无效（INVALID_ARGS）。list_agents 不接受参数。请使用空对象。',
        },
      ],
    },
  ]);
});

it('replays only a verified context-free schedule list when the older call context is no longer authorized', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('independent-schedule-list'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const callId = ToolCallId('historical-schedule-list');
  const call = createAssistantMessage({
    source: { ...model, replayState: { fixture: 'previous provider state' } },
    content: [
      {
        type: 'tool-call',
        name: 'schedule_list',
        id: callId,
        arguments: '{ }',
      },
    ],
  });
  const result = createToolResultMessage({
    callId,
    isError: false,
    content: [{ type: 'text', text: '[{"id":"schedule","title":"提醒"}]' }],
  });
  session.append('turn/start', { turn: 1 });
  const step = session.append('step/start', { turn: 1, step: 1 });
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'assistant',
    anchor: step.seq,
    sources: [
      skillHistorySource('retired', 'sha256:' + '1'.repeat(64), 'model'),
    ],
  });
  session.append(
    'assistant/message',
    { turn: 1, step: 1, message: call, stream: [] },
    { surfaceOp: 'append' },
  );
  const dispatched = session.append('tool/call', {
    turn: 1,
    step: 1,
    callId,
    name: 'schedule_list',
    arguments: '{ }',
  });
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'catalog',
    callId,
    digest: skillContentDigest(result.content),
    replaySession: session.id,
  });
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: result },
    {
      surfaceOp: 'append',
      sourceEventSeqs: [dispatched.seq],
    },
  );
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  session.append('turn/start', { turn: 2 });
  const events = session.snapshotEvents();
  const history = readSkillHistory(events, session.id);
  const request = {
    ...model,
    messages: [call, result],
    tools: [
      {
        name: 'schedule_list',
        description: 'List reminders',
        parameters: { type: 'object' },
      },
    ],
  };
  const projected = projectSkillHistory(request, history, new Set(), undefined);
  expect(projected.sources.size).toBe(0);
  expect(projected.request.messages).toEqual([
    {
      ...call,
      source: { kind: 'model', ...model },
      content: [{ ...call.content[0], arguments: '{}' }],
    },
    result,
  ]);
  const changed = {
    ...result,
    content: [{ type: 'text' as const, text: 'unverified content' }],
  };
  expect(
    projectSkillHistory(
      { ...request, messages: [call, changed] },
      history,
      new Set(),
      undefined,
    ).request.messages,
  ).toEqual([]);
  expect(
    projectSkillHistory(
      { ...request, tools: [] },
      history,
      new Set(),
      undefined,
    ).request.messages,
  ).toEqual([]);
  expect(
    projectSkillHistory(
      request,
      readSkillHistory(events, SessionId('other-schedule-session')),
      new Set(),
      undefined,
    ).request.messages,
  ).toEqual([]);
});

it('preserves same-version Skill lineage through native pruning, reminders, questions and compaction', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('native-skill-history-fixture'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const name = 'weekly-records';
  const revision = 'sha256:' + '1'.repeat(64);
  const pin = skillHistorySource(name, revision, 'model');
  const opaque = 'private workflow sample';
  const human = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Review this week.' }],
  });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', human, { surfaceOp: 'append' });
  session.append('step/start', { turn: 1, step: 1 });
  const loadId = ToolCallId('native-load');
  const load = createAssistantMessage({
    source: model,
    content: [
      {
        type: 'tool-call',
        name: 'skill',
        id: loadId,
        arguments: '{"name":"weekly-records"}',
      },
    ],
  });
  const first = session.append(
    'assistant/message',
    { message: load, turn: 1, step: 1, stream: [] },
    { surfaceOp: 'append' },
  );
  const header =
    '<skill_content name="weekly-records">\n<skill_resources>\nResources for this skill: AllRice instruction-only Skill\n';
  const body = createToolResultMessage({
    callId: loadId,
    isError: false,
    content: [{ type: 'text', text: header + opaque.repeat(700) }],
  });
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'load',
    callId: loadId,
    name,
    revision,
    digest: skillContentDigest(body.content),
  });
  const result = session.append(
    'tool/result',
    { message: body, turn: 1, step: 1 },
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 1, step: 1 });
  const trimmed: typeof body = {
    ...body,
    content: [
      {
        type: 'text',
        text: header + opaque + '\n[pruned by the native compactor]',
      },
    ],
  };
  session.append(
    'tool/result',
    { ...result.data, message: trimmed },
    {
      surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq },
      sourceEventSeqs: [result.seq],
    },
  );

  const step = session.append('step/start', { turn: 1, step: 2 });
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'assistant',
    anchor: step.seq,
    sources: [pin],
  });
  const questionId = ToolCallId('native-question');
  const question = createAssistantMessage({
    source: model,
    content: [
      {
        type: 'tool-call',
        id: questionId,
        name: 'ask_user_question',
        arguments: JSON.stringify({ prompt: opaque }),
      },
    ],
  });
  session.append(
    'assistant/message',
    { message: question, turn: 1, step: 2, stream: [] },
    { surfaceOp: 'append' },
  );
  const answer = createToolResultMessage({
    callId: questionId,
    isError: false,
    content: [{ type: 'text', text: 'Question was shown.' }],
  });
  session.append(
    'tool/result',
    { message: answer, turn: 1, step: 2 },
    { surfaceOp: 'append' },
  );
  const reminders = [5, 8].map((count) =>
    createUserMessage({
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: `ask_user_question × ${count}`,
      },
      content: [
        {
          type: 'text',
          text: `Repeated tool call detected:\n- consecutive_calls: ${count}\n- arguments: ${opaque}`,
        },
      ],
    }),
  );
  for (const reminder of reminders)
    session.append('user/message', reminder, { surfaceOp: 'append' });
  const reply = createUserMessage({
    source: {
      kind: 'user-question-reply',
      callId: questionId,
      outcome: 'answered',
    },
    content: [
      {
        type: 'text',
        text: JSON.stringify({ question: opaque, answer: 'Yes' }),
      },
    ],
  });
  const last = session.append('user/message', reply, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 2 });

  const history = () => readSkillHistory(session.snapshotEvents());
  const request: GenerateOptions = {
    ...model,
    messages: [human, load, trimmed, question, answer, ...reminders, reply],
  };
  expect(needsLiveSkillProof(request, history())).toBe(true);
  expect(
    projectSkillHistory(request, history(), new Set([pin]), undefined).request,
  ).toBe(request);
  for (const allowed of [
    [],
    [skillHistorySource(name, 'sha256:' + '2'.repeat(64), 'model')],
  ])
    expect(
      projectSkillHistory(request, history(), new Set(allowed), undefined)
        .request.messages,
    ).toEqual([human]);

  const compactionId = CompactionId('native-skill-history-compaction');
  const opened = session.append('compaction/start', { compactionId, turn: 1 });
  const compact = { ...request, purpose: 'compaction' as const };
  expect(
    projectSkillHistory(compact, history(), new Set(), undefined).request
      .messages,
  ).toEqual([human]);
  projectSkillHistory(compact, history(), new Set([pin]), (proof) =>
    appendPluginRecord(session, skillHistoryRecord, proof),
  );
  const checkpoint = createUserMessage({
    source: { kind: 'compact-checkpoint', compactionId },
    content: [{ type: 'text', text: `Summary of ${opaque}` }],
  });
  const shadowed = session.surface.nodes.slice(1);
  const summarized = session.append('compaction/summary', {
    compactionId,
    summary: [...checkpoint.content],
    rawOutput: [...checkpoint.content],
    llmStreamCall: true,
    shadowedRange: { start: first.seq, end: last.seq },
    shadowedSeqs: [...shadowed],
    shadowedTokenCount: 1,
    ...model,
  });
  session.append('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: last.seq },
    sourceEventSeqs: [opened.seq, summarized.seq, ...shadowed],
  });
  session.append('compaction/end', { compactionId, turn: 1 });
  const afterCompaction = { ...request, messages: [human, checkpoint] };
  expect(
    projectSkillHistory(afterCompaction, history(), new Set([pin]), undefined)
      .request,
  ).toBe(afterCompaction);
  expect(
    projectSkillHistory(afterCompaction, history(), new Set(), undefined)
      .request.messages,
  ).toEqual([human]);
});

it('checks catalog disclosures and standalone resources without discarding native entries', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('catalog-and-resource-fixture'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const revision = 'sha256:' + '3'.repeat(64);
  const name = 'managed-weekly';
  const pin = skillHistorySource(name, revision, 'model');
  const catalog = createUserMessage({
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      entries: [
        { name, description: 'private catalog entry' },
        { name: 'native-local', description: 'local instructions' },
      ],
      ...{ allriceCatalogRevisions: [revision, null] },
    },
    content: [
      {
        type: 'text',
        text: '<available_skills>\n- `managed-weekly`: private catalog entry\n- `native-local`: local instructions\n</available_skills>',
      },
    ],
  });
  const callId = ToolCallId('standalone-official-skill-resource');
  const call = createAssistantMessage({
    source: model,
    content: [
      {
        type: 'tool-call',
        id: callId,
        name: 'mcp__allrice__vocational_workspace_skill_read',
        arguments: JSON.stringify({ skill: name, path: 'notes.md' }),
      },
    ],
  });
  const result = createToolResultMessage({
    callId,
    isError: false,
    content: [{ type: 'text', text: 'private resource marker' }],
  });
  session.append('turn/start', { turn: 1 });
  // The resource call takes place before any skill load or catalog disclosure.
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: call,
      stream: [],
    },
    { surfaceOp: 'append' },
  );
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'resource',
    callId,
    name,
    revision,
    digest: skillContentDigest(result.content),
  });
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: result },
    {
      surfaceOp: 'append',
    },
  );
  session.append('user/message', catalog, { surfaceOp: 'append' });
  const step = session.append('step/start', { turn: 1, step: 2 });
  const before: GenerateOptions = {
    ...model,
    messages: [call, result, catalog],
  };
  const history = () => readSkillHistory(session.snapshotEvents());
  expect(
    needsLiveSkillProof({ ...before, messages: [catalog] }, history()),
  ).toBe(true);
  projectSkillHistory(before, history(), new Set([pin]), (proof) => {
    expect(proof.anchor).toBe(step.seq);
    appendPluginRecord(session, skillHistoryRecord, proof);
  });
  const derived = createAssistantMessage({
    source: model,
    content: [
      { type: 'text', text: 'A response based on the catalog and resource' },
    ],
  });
  session.append(
    'assistant/message',
    { message: derived, turn: 1, step: 2, stream: [] },
    { surfaceOp: 'append' },
  );
  const request: GenerateOptions = {
    ...model,
    messages: [call, result, catalog, derived],
  };
  expect(
    projectSkillHistory(request, history(), new Set([pin]), undefined).request,
  ).toBe(request);
  const revoked = projectSkillHistory(request, history(), new Set(), undefined);
  expect(revoked.request.messages).toHaveLength(1);
  expect(revoked.request.messages[0]).toMatchObject({
    content: [
      {
        type: 'text',
        text: '<available_skills>\n- `native-local`: local instructions\n</available_skills>',
      },
    ],
    source: {
      entries: [{ name: 'native-local', description: 'local instructions' }],
      allriceCatalogRevisions: [null],
    },
  });

  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  session.append('turn/start', { turn: 2 });
  const schedule = createUserMessage({
    source: { kind: 'schedule' } as unknown as Parameters<
      typeof createUserMessage
    >[0]['source'],
    content: [{ type: 'text', text: 'Run the scheduled private note.' }],
  });
  const scheduledInput = session.append('user/message', schedule, {
    surfaceOp: 'append',
  });
  session.append('step/start', { turn: 2, step: 1 });
  const ctx = new Context();
  const agent = { id: session.id, session } as unknown as Agent;
  ctx.provide('agents', { get: () => agent } as unknown as Context['agents']);
  const guard = installSkillLoadGuard(
    ctx,
    renderSkillContent,
    (current, proof) => appendPluginRecord(current, skillHistoryRecord, proof),
  );
  const scheduledRequest = {
    ...request,
    sessionId: session.id,
    messages: [...request.messages, schedule],
  };
  const signal = new AbortController().signal;
  const admit = async (visible = true) => ({
    ids: new Set([schedule.id]),
    messages: new Set(visible ? [schedule] : []),
    turn: 2,
    independentOfHuman: true,
  });
  try {
    await expect(
      guard.prepareHistory(scheduledRequest, signal),
    ).rejects.toThrow('暂时无法核对技能授权');
    const prepared = await guard.prepareHistory(scheduledRequest, signal, () =>
      admit(),
    );
    expect(prepared).not.toHaveProperty('fence');
    expect(prepared.request.messages).toEqual([
      ...revoked.request.messages,
      schedule,
    ]);
    const scheduleListCall = ToolCallId('current-schedule-list');
    const answer = createAssistantMessage({
      source: model,
      content: [
        { type: 'text', text: 'Checking the scheduled private note.' },
        {
          type: 'tool-call',
          id: scheduleListCall,
          name: 'schedule_list',
          arguments: '{}',
        },
      ],
    });
    session.append(
      'assistant/message',
      { message: answer, turn: 2, step: 1, stream: [] },
      { surfaceOp: 'append' },
    );
    const scheduleResult = createToolResultMessage({
      callId: scheduleListCall,
      isError: false,
      content: [{ type: 'text', text: 'Current schedule details.' }],
    });
    const dispatch = session.append('tool/call', {
      turn: 2,
      step: 1,
      callId: scheduleListCall,
      name: 'schedule_list',
      arguments: '{}',
    });
    appendPluginRecord(session, skillHistoryRecord, {
      version: 1,
      phase: 'catalog',
      callId: scheduleListCall,
      digest: skillScheduleCatalogDigest(session.id, scheduleResult.content),
      replaySession: session.id,
    });
    session.append(
      'tool/result',
      { message: scheduleResult, turn: 2, step: 1 },
      { surfaceOp: 'append', sourceEventSeqs: [dispatch.seq] },
    );
    session.append('step/end', { turn: 2, step: 1 });
    session.append('step/start', { turn: 2, step: 2 });
    const inProgress = {
      ...scheduledRequest,
      messages: [...scheduledRequest.messages, answer, scheduleResult],
    };
    const nextStep = await guard.prepareHistory(inProgress, signal, () =>
      admit(),
    );
    expect(nextStep.request.messages).toEqual([
      ...revoked.request.messages,
      schedule,
      answer,
      scheduleResult,
    ]);
    session.append('step/end', { turn: 2, step: 2 });
    const compactionId = CompactionId('current-reminder-compaction');
    const opened = session.append('compaction/start', {
      compactionId,
      turn: 2,
    });
    await guard.prepareHistory(
      { ...inProgress, messages: [schedule], purpose: 'compaction' },
      signal,
      () => admit(),
    );
    const checkpoint = createUserMessage({
      source: { kind: 'compact-checkpoint', compactionId },
      content: [
        { type: 'text', text: 'Summary of the currently admitted reminder.' },
      ],
    });
    const summarized = session.append('compaction/summary', {
      compactionId,
      summary: [...checkpoint.content],
      rawOutput: [...checkpoint.content],
      llmStreamCall: true,
      shadowedRange: { start: scheduledInput.seq, end: scheduledInput.seq },
      shadowedSeqs: [scheduledInput.seq],
      shadowedTokenCount: 1,
      ...model,
    });
    session.append('user/message', checkpoint, {
      surfaceOp: {
        op: 'replace',
        startSeq: scheduledInput.seq,
        endSeq: scheduledInput.seq,
      },
      sourceEventSeqs: [opened.seq, summarized.seq, scheduledInput.seq],
    });
    session.append('compaction/end', { compactionId, turn: 2 });
    const compacted = {
      ...inProgress,
      messages: [...request.messages, checkpoint, answer, scheduleResult],
    };
    const resumed = await guard.prepareHistory(compacted, signal, () =>
      admit(false),
    );
    expect(resumed.request.messages).toEqual([
      ...revoked.request.messages,
      checkpoint,
      answer,
      scheduleResult,
    ]);
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 3 });
    const ordinary = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Start a new request.' }],
    });
    session.append('user/message', ordinary, { surfaceOp: 'append' });
    expect(
      projectSkillHistory(
        {
          ...compacted,
          messages: [...compacted.messages, ordinary],
        },
        history(),
        new Set(),
        undefined,
      ).request.messages,
    ).toEqual([...revoked.request.messages, ordinary]);
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 4 });
    const goal = createUserMessage({
      source: {
        kind: 'goal',
        goalId: GoalId('fixture-goal'),
        revision: 1,
        round: 1,
      },
      content: [{ type: 'text', text: 'Execute the admitted Goal.' }],
    });
    session.append('user/message', goal, { surfaceOp: 'append' });
    const goalPrepared = await guard.prepareHistory(
      {
        ...compacted,
        messages: [...compacted.messages, ordinary, goal],
      },
      signal,
      async () => ({
        ids: new Set([goal.id]),
        messages: new Set([goal]),
        turn: 4,
        independentOfHuman: true,
      }),
    );
    expect(goalPrepared.request.messages).toEqual([
      ...revoked.request.messages,
      ordinary,
      goal,
    ]);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('projects a resource correction only while its exact skill revision remains available', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('resource-correction'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const name = 'current-skill';
  const revision = 'sha256:' + '4'.repeat(64);
  const callId = ToolCallId('resource-correction');
  const call = createAssistantMessage({
    source: model,
    content: [
      {
        type: 'tool-call',
        id: callId,
        name: 'mcp__allrice__vocational_workspace_skill_read',
        arguments: JSON.stringify({ skill: 'typo', path: 'guide.txt' }),
      },
    ],
  });
  const result = createToolResultMessage({
    callId,
    isError: true,
    content: [
      { type: 'text', text: 'Error: current-skill has references/guide.txt' },
    ],
  });
  session.append('turn/start', { turn: 1 });
  session.append(
    'assistant/message',
    { turn: 1, step: 1, message: call, stream: [] },
    { surfaceOp: 'append' },
  );
  appendPluginRecord(session, skillHistoryRecord, {
    version: 1,
    phase: 'resource',
    callId,
    name,
    revision,
    rejected: true,
    digest: skillContentDigest(result.content),
  });
  session.append(
    'tool/result',
    { turn: 1, step: 1, message: result },
    { surfaceOp: 'append' },
  );
  const history = readSkillHistory(session.snapshotEvents());
  const request: GenerateOptions = { ...model, messages: [call, result] };
  const pin = skillHistorySource(name, revision, 'model');
  expect(
    projectSkillHistory(request, history, new Set([pin]), undefined).request
      .messages,
  ).toEqual([call, result]);
  expect(
    projectSkillHistory(request, history, new Set(), undefined).request
      .messages,
  ).toEqual([]);
});

it('keeps an admitted reminder and a live Skill separately authorized through mixed-turn compaction', async () => {
  const session = await createDetachedFixtureSession(
    SessionId('mixed-reminder-compaction'),
  );
  const model = { provider: 'fixture', model: 'local' };
  const skill = (name: string, digit: string) => {
    const revision = 'sha256:' + digit.repeat(64);
    return createUserMessage({
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [{ name, description: 'Fixture instructions' }],
        ...{ allriceCatalogRevisions: [revision] },
      },
      content: [
        {
          type: 'text',
          text:
            '<available_skills>\n- `' +
            name +
            '`: Fixture instructions\n</available_skills>',
        },
      ],
    });
  };
  const old = skill('retired', '1');
  const live = skill('active', '2');
  const allowed = new Set([
    skillHistorySource('active', 'sha256:' + '2'.repeat(64), 'model'),
  ]);
  const human = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Review this separately.' }],
  });
  const schedule = createUserMessage({
    source: { kind: 'schedule' } as unknown as Parameters<
      typeof createUserMessage
    >[0]['source'],
    content: [{ type: 'text', text: 'Run the admitted reminder.' }],
  });
  const admission = {
    messages: new Set([schedule]),
    ids: new Set([schedule.id]),
    turn: 2,
    independentOfHuman: false,
  };
  const history = () => readSkillHistory(session.snapshotEvents());
  const append: Parameters<typeof projectSkillHistory>[3] = (proof) =>
    appendPluginRecord(session, skillHistoryRecord, proof);
  session.append('turn/start', { turn: 1 });
  session.append('user/message', old, { surfaceOp: 'append' });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  session.append('turn/start', { turn: 2 });
  session.append('user/message', human, { surfaceOp: 'append' });
  const adopted = session.append('user/message', schedule, {
    surfaceOp: 'append',
  });
  const catalog = session.append('user/message', live, { surfaceOp: 'append' });
  session.append('step/start', { turn: 2, step: 1 });
  const first = projectSkillHistory(
    { ...model, messages: [old, human, schedule, live] },
    history(),
    allowed,
    append,
    admission,
  );
  expect(first.request.messages).toEqual([human, schedule, live]);
  expect(first.sources).toEqual(allowed);
  const callId = ToolCallId('mixed-reminder-tool');
  const assistant = createAssistantMessage({
    source: model,
    content: [
      { type: 'tool-call', name: 'todo_write', id: callId, arguments: '{}' },
    ],
  });
  const result = createToolResultMessage({
    callId,
    isError: false,
    content: [{ type: 'text', text: 'Recorded the authorized steps.' }],
  });
  session.append(
    'assistant/message',
    { message: assistant, turn: 2, step: 1, stream: [] },
    { surfaceOp: 'append' },
  );
  session.append(
    'tool/result',
    { message: result, turn: 2, step: 1 },
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 2, step: 1 });
  const compactionId = CompactionId('mixed-reminder');
  const opened = session.append('compaction/start', { compactionId, turn: 2 });
  const compaction = projectSkillHistory(
    { ...model, purpose: 'compaction', messages: [schedule, live] },
    history(),
    allowed,
    append,
    admission,
  );
  expect(compaction.sources).toEqual(allowed);
  const checkpoint = createUserMessage({
    source: { kind: 'compact-checkpoint', compactionId },
    content: [
      { type: 'text', text: 'Summary of the reminder and the active Skill.' },
    ],
  });
  const summarized = session.append('compaction/summary', {
    ...model,
    compactionId,
    summary: [...checkpoint.content],
    rawOutput: [...checkpoint.content],
    llmStreamCall: true,
    shadowedRange: { start: adopted.seq, end: catalog.seq },
    shadowedSeqs: [adopted.seq, catalog.seq],
    shadowedTokenCount: 1,
  });
  session.append('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: adopted.seq, endSeq: catalog.seq },
    sourceEventSeqs: [opened.seq, summarized.seq, adopted.seq, catalog.seq],
  });
  session.append('compaction/end', { compactionId, turn: 2 });
  const after = { ...model, messages: [human, checkpoint, assistant, result] };
  const afterAdmission = { ...admission, messages: new Set<never>() };
  const resumed = projectSkillHistory(
    after,
    history(),
    allowed,
    undefined,
    afterAdmission,
  );
  expect(resumed.request.messages).toEqual(after.messages);
  expect(resumed.sources).toEqual(allowed);
  expect(
    projectSkillHistory(after, history(), new Set(), undefined, afterAdmission)
      .request.messages,
  ).toEqual([human]);
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
  session.append('turn/start', { turn: 3 });
  expect(
    projectSkillHistory(after, history(), allowed, undefined, {
      ...afterAdmission,
      turn: 3,
    }).request.messages,
  ).toEqual([human]);
});

it('keeps the live source for an admitted steer and fails closed when its original occurrence differs', async () => {
  const ctx = new Context();
  const session = await createDetachedFixtureSession(
    SessionId('native-scoped-steer'),
  );
  const agent = { id: session.id, session } as unknown as Agent;
  const abort = new AbortController();
  const scopeId = 'scope-original';
  const fence = 'sha256:' + '7'.repeat(64);
  const name = 'read-current-catalog';
  let description = '原来的目录说明';
  let revision = 'sha256:' + '8'.repeat(64);
  const identity = {
    organizationId: 'org-id',
    workspaceId: 'workspace-id',
    personId: 'person-id',
    employeeInstanceId: 'instance-id',
    employeeRevision: 1,
    employeeVersionId: 'version-id',
    threadId: 'thread-id',
  };
  const skills = new PrincipalSkillClient(
    scopeId,
    abort.signal,
    (frame) => {
      if (frame.type === 'skill-read')
        skills.receive({
          type: 'skill-result',
          id: frame.id,
          result: {
            kind: 'catalog',
            entries: [
              {
                name,
                description,
                revision,
                userInvocable: true,
                modelInvocable: true,
              },
            ],
            fence,
          },
        });
    },
    () => {},
  );
  const issue = {
    access: 'execute' as const,
    identity,
    root: {
      nativeSessionId: session.id,
      rootBindingRef: 'preset',
      rootOriginDigest: 'origin',
    },
    scopeId,
  };
  const message = (scopeId: string, steerTargetMessageId?: string) =>
    createUserMessage({
      source: {
        kind: 'user',
        rpcId: 'human-request',
        principal: {
          kind: 'allrice-d-entry',
          identity,
          scopeId,
          ...(steerTargetMessageId && { steerTargetMessageId }),
        },
      } as Parameters<typeof createUserMessage>[0]['source'],
      content: [{ type: 'text', text: '继续检查下一项。' }],
    });
  const original = message(scopeId);
  try {
    await ctx.plugin(SkillRegistry);
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents']);
    ctx.provide('tools', {} as Context['tools']);
    const principal = installPrincipalSkillProvider(
      ctx,
      new Map([
        [
          scopeId,
          {
            issue,
            current: <T>(read: () => Promise<T>) => read(),
            abort,
            skills,
          },
        ],
      ]),
    );
    await ctx.inject(['skills', 'agents', 'tools'], () => {});
    const preStep = (
      input: ReturnType<typeof message>,
      step: number,
      enter = async () => ({ kind: 'enter' as const, messages: [input] }),
    ) =>
      ctx.waterfall(
        'agent/pre-step',
        {
          agent,
          messages: [input],
          turn: 1,
          step,
          signal: abort.signal,
          modelSelection: { provider: 'fixture', model: 'local' },
        },
        enter,
      );
    session.append('turn/start', { turn: 1 });
    await preStep(original, 1);
    session.append('user/message', original, { surfaceOp: 'append' });
    await preStep(message('verified-steer', original.id), 2);
    await expect(
      principal.readCurrent(agent, abort.signal),
    ).resolves.toMatchObject({ fence });
    const steered = message('verified-steer', original.id);
    await expect(
      preStep(steered, 3, async () => {
        const lookup = { scope: agent, signal: abort.signal };
        const before = await ctx.skills.snapshot(lookup);
        expect(before.skills[0]?.description).toBe(description);
        const catalog = createUserMessage({
          source: {
            kind: 'skill-catalog',
            form: 'catalog',
            entries: [{ name, description }],
          },
          content: [
            {
              type: 'text',
              text:
                '<available_skills>\n- `' +
                name +
                '`: ' +
                description +
                '\n</available_skills>',
            },
          ],
        });
        description = '已经替换的目录说明';
        revision = 'sha256:' + '9'.repeat(64);
        skills.receive({ type: 'skills-changed' });
        principal.invalidate();
        const rediscovered = await ctx.skills.snapshot(lookup);
        expect(rediscovered.skills[0]?.description).toBe(description);
        return { kind: 'enter', messages: [steered, catalog] };
      }),
    ).rejects.toThrow('暂时无法核对技能授权');
    await preStep(message('wrong-steer', 'another-round'), 4);
    await expect(principal.readCurrent(agent, abort.signal)).rejects.toThrow(
      '暂时无法核对技能授权',
    );
  } finally {
    abort.abort();
    await ctx.fiber.dispose();
  }
});

it('aborts the request if the native digest reuses a visible catalog and a later Skill body is rediscovered', async () => {
  const ctx = new Context();
  const session = await createDetachedFixtureSession(
    SessionId('native-catalog-observation'),
  );
  const agent = { id: session.id, session } as unknown as Agent;
  const abort = new AbortController();
  const scopeId = 'catalog-race-scope';
  const oldRevision = 'sha256:' + '1'.repeat(64);
  const newRevision = 'sha256:' + '2'.repeat(64);
  const names = ['catalog-first', 'catalog-second'];
  let secondRevision = oldRevision;
  let invalidate = () => {};
  const bodyReads: [string, string][] = [];
  const skills = new PrincipalSkillClient(
    scopeId,
    abort.signal,
    (frame) => {
      if (frame.type !== 'skill-read') return;
      const { read } = frame;
      if (read.kind === 'list') {
        skills.receive({
          type: 'skill-result',
          id: frame.id,
          result: {
            kind: 'catalog',
            entries: names.map((name) => ({
              name,
              description: 'Stable description for ' + name,
              revision: name === names[0] ? oldRevision : secondRevision,
              modelInvocable: true,
              userInvocable: true,
            })),
          },
        });
      } else {
        bodyReads.push([read.name, read.revision]);
        skills.receive({
          type: 'skill-result',
          id: frame.id,
          result: { kind: 'body', content: 'Instructions for ' + read.name },
        });
        if (read.name === names[0]) {
          secondRevision = newRevision;
          skills.receive({ type: 'skills-changed' });
        }
      }
    },
    () => invalidate(),
  );
  const identity = {
    organizationId: 'catalog-org',
    workspaceId: 'catalog-workspace',
    personId: 'catalog-owner',
    employeeInstanceId: 'catalog-instance',
    employeeRevision: 1,
    employeeVersionId: 'catalog-version',
    threadId: 'catalog-thread',
  };
  const issue = {
    access: 'execute' as const,
    identity,
    root: {
      nativeSessionId: session.id,
      rootBindingRef: 'catalog-binding',
      rootOriginDigest: 'catalog-origin',
    },
    scopeId,
  };
  const step = (text: string, step: number) => {
    const message = createUserMessage({
      source: {
        kind: 'user',
        rpcId: 'catalog-request',
        principal: { kind: 'allrice-d-entry', identity, scopeId },
      },
      content: [{ type: 'text', text }],
    });
    return ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [message],
        turn: 1,
        step,
        signal: abort.signal,
        modelSelection: { provider: 'fixture', model: 'local' },
      },
      async () => ({ kind: 'enter' as const, messages: [message] }),
    );
  };
  try {
    await ctx.plugin(SkillRegistry);
    const tools = new Map<string, unknown>();
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents']);
    ctx.provide('tools', {
      register: (tool: { name: string }) => tools.set(tool.name, tool),
      get: (name: string) => tools.get(name),
    } as unknown as Context['tools']);
    ctx.provide('workingDirectory', {
      ensure: async () => process.cwd(),
      host: () => undefined,
    } as unknown as Context['workingDirectory']);
    await ctx.plugin(NativeSkillTool, {});
    const principal = installPrincipalSkillProvider(
      ctx,
      new Map([
        [
          scopeId,
          {
            issue,
            current: <T>(read: () => Promise<T>) => read(),
            abort,
            skills,
          },
        ],
      ]),
    );
    invalidate = principal.invalidate;
    await ctx.inject(['skills', 'agents', 'tools'], () => {});
    session.append('turn/start', { turn: 1 });
    const initial = await step('Read the available Skills.', 1);
    if (initial.kind !== 'enter') throw Error('Native pre-step was rejected');
    const catalog = initial.messages.find(
      ({ source }) => source.kind === 'skill-catalog',
    );
    expect(catalog?.source).toMatchObject({
      entries: names.map((name) => ({
        name,
        description: 'Stable description for ' + name,
      })),
      allriceCatalogRevisions: [oldRevision, oldRevision],
    });
    for (const message of initial.messages)
      session.append('user/message', message, { surfaceOp: 'append' });
    const unchanged = await step('Keep the visible catalog.', 2);
    if (unchanged.kind !== 'enter') throw Error('Native pre-step was rejected');
    expect(unchanged.messages.map(({ source }) => source.kind)).toEqual([
      'user',
    ]);
    const dispatch = vi.fn();
    await expect(
      step('/catalog-first /catalog-second', 3).then(dispatch),
    ).rejects.toThrow('暂时无法核对技能授权');
    expect(bodyReads).toEqual([
      [names[0], oldRevision],
      [names[1], newRevision],
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    abort.abort();
    await ctx.fiber.dispose();
  }
});
