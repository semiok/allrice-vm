import { CompactionId } from '@deepseek-ai/dsh-compaction';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm';
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand';
import {
  appendPluginRecord,
  Session,
  SessionId,
} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import { expect, it } from 'vitest';
import {
  needsLiveSkillProof,
  projectSkillHistory,
  readSkillHistory,
  skillContentDigest,
  skillHistoryRecord,
  skillHistorySource,
} from './skill-history.js';

it('preserves same-version Skill lineage through native pruning, reminders, questions and compaction', () => {
  const session = Session.create(SessionId('native-skill-history-fixture'));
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
