import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { isNativeTurnAdvisory } from './tool-disclosure.js';

export function isPrincipalSkill(skill: {
  provider?: unknown;
  resourceBase?: unknown;
}): skill is {
  provider: 'allrice-capabilities';
  resourceBase: { kind: 'opaque'; description: string };
} {
  const resources = skill.resourceBase;
  return (
    skill.provider === 'allrice-capabilities' &&
    !!resources &&
    typeof resources === 'object' &&
    'kind' in resources &&
    resources.kind === 'opaque' &&
    'description' in resources &&
    resources.description === 'AllRice instruction-only Skill'
  );
}
export const skillHistoryRecord = 'plugin:allrice/skill-history';
const unknownSource = 'unknown';
const managedInstructions =
  /^<skill_content name="([a-z0-9]+(?:-[a-z0-9]+)*)">\n<skill_resources>\nResources for this skill: AllRice instruction-only Skill\n/u;
const revisionPattern = /^sha256:[a-f0-9]{64}$/u;
type Message = GenerateOptions['messages'][number];
type Phase = 'assistant' | 'compaction';
type Dispatch = { version: 1; phase: Phase; anchor: number; sources: string[] };
type Load = {
  version: 1;
  phase: 'load';
  callId: string;
  name: string;
  revision: string;
  digest: string;
};
type Proof = Dispatch | Load;
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [skillHistoryRecord]: Proof;
  }
}
export type AppendSkillHistory = (session: Session, record: Proof) => void;

export const skillContentDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function skillHistorySource(
  name: string,
  revision: string,
  mode: 'model' | 'user',
) {
  return `${mode}:${name}:${revision}`;
}

const readManagedName = (message: Pick<Message, 'content'>) => {
  const block = message.content[0];
  if (block?.type !== 'text') return;
  // r1-exempt(own-text): 匹配 DSH 技能工具或显式调用生成的固定信封头，仅据此识别需复查授权的正文。
  return managedInstructions.exec(block.text)?.[1];
};

const noSources: readonly string[] = [];

function mergeSources(sources: Iterable<readonly string[]>) {
  const merged = new Set<string>();
  for (const pins of sources) for (const pin of pins) merged.add(pin);
  return [...merged];
}

/** Attribute retained tool results and model-derived messages against the
 * native journal. Earlier sessions without a dispatch proof conservatively
 * inherit any managed Skill instructions they may have seen. */
export function readSkillHistory(events: readonly SessionEvent[]) {
  const byMessage = new Map<string, readonly string[]>();
  const byCall = new Map<string, readonly string[]>();
  const loads = new Map<string, Load>();
  const summaries = new Map<
    number,
    { id: string; sources: readonly string[] }
  >();
  const inherited = new Set<string>();
  let assistant: { anchor: number; sources?: readonly string[] } | undefined;
  let compaction:
    { anchor: number; id: string; sources?: readonly string[] } | undefined;

  function attach(id: string, sources: readonly string[]) {
    if (sources.length) byMessage.set(id, sources);
    for (const source of sources) inherited.add(source);
  }
  const fallback = () => [...inherited];

  for (const event of events) {
    const recordEvent = event as {
      type: string;
      ignorable?: boolean;
      data: unknown;
    };
    if (
      recordEvent.type === skillHistoryRecord &&
      recordEvent.ignorable &&
      recordEvent.data &&
      typeof recordEvent.data === 'object'
    ) {
      const record = recordEvent.data as Proof;
      if (record.version !== 1) continue;
      if (record.phase === 'load') {
        if (
          typeof record.callId === 'string' &&
          typeof record.name === 'string' &&
          typeof record.revision === 'string' &&
          revisionPattern.test(record.revision) &&
          typeof record.digest === 'string'
        )
          loads.set(record.callId, record);
        continue;
      }
      const target =
        record.phase === 'assistant'
          ? assistant
          : record.phase === 'compaction'
            ? compaction
            : undefined;
      if (
        target &&
        target.anchor === record.anchor &&
        Array.isArray(record.sources) &&
        record.sources.every((source) => typeof source === 'string')
      )
        target.sources = record.sources;
      continue;
    }
    switch (event.type) {
      case 'step/start':
        assistant = { anchor: event.seq };
        break;
      case 'assistant/attempt':
        if (assistant) assistant.sources = undefined;
        break;
      case 'step/end':
      case 'turn/end':
        assistant = undefined;
        break;
      case 'compaction/start':
        compaction = { anchor: event.seq, id: event.data.compactionId };
        break;
      case 'compaction/summary':
        if (
          compaction?.id === event.data.compactionId &&
          event.data.llmStreamCall === true
        )
          summaries.set(event.seq, {
            id: compaction.id,
            sources: compaction.sources ?? fallback(),
          });
        break;
      case 'compaction/end':
        compaction = undefined;
        break;
      case 'assistant/message': {
        const sources = assistant?.sources ?? fallback();
        attach(event.data.message.id, sources);
        for (const block of event.data.message.content)
          if (block.type === 'tool-call') byCall.set(block.id, sources);
        break;
      }
      case 'tool/result': {
        const { message } = event.data;
        const name = !message.isError && readManagedName(message);
        const load = loads.get(message.toolCallId);
        loads.delete(message.toolCallId);
        const revision =
          name &&
          load?.name === name &&
          load.digest === skillContentDigest(message.content) &&
          load.revision;
        const own = name
          ? [
              revision
                ? skillHistorySource(name, revision, 'model')
                : unknownSource,
            ]
          : noSources;
        attach(
          message.id,
          mergeSources([byCall.get(message.toolCallId) ?? fallback(), own]),
        );
        break;
      }
      case 'user/message': {
        const message = event.data;
        const source = message.source;
        switch (source.kind) {
          case 'skill-invocation': {
            const name = readManagedName(message);
            if (!name) break;
            const revision =
              'allriceSkillRevision' in source && source.allriceSkillRevision;
            attach(message.id, [
              typeof revision === 'string' && revisionPattern.test(revision)
                ? skillHistorySource(name, revision, 'user')
                : unknownSource,
            ]);
            break;
          }
          case 'compact-checkpoint': {
            const summary = event.sourceEventSeqs
              ?.map((seq) => summaries.get(seq))
              .find((item) => item?.id === source.compactionId);
            attach(message.id, summary?.sources ?? fallback());
            break;
          }
          case 'user':
          case 'user-question-reply':
            break;
          default:
            if (!isNativeTurnAdvisory(message)) attach(message.id, fallback());
        }
        break;
      }
    }
  }
  return { byMessage, inherited, assistant, compaction };
}

export function projectSkillHistory(
  request: GenerateOptions,
  history: ReturnType<typeof readSkillHistory>,
  allowed: ReadonlySet<string>,
  append: ((proof: Dispatch) => void) | undefined,
) {
  const sourcesFor = (message: Message) =>
    (message.id ? history.byMessage.get(message.id) : undefined) ??
    ((message.role === 'tool' ||
      (message.role === 'user' &&
        'source' in message &&
        message.source?.kind === 'skill-invocation')) &&
    readManagedName(message)
      ? [unknownSource]
      : noSources);
  const visible = (message: Message) =>
    sourcesFor(message).every((source) => allowed.has(source));
  const forbiddenCalls = new Set<string>();
  for (const message of request.messages) {
    if (visible(message)) continue;
    if (message.role === 'tool') forbiddenCalls.add(message.toolCallId);
    if (message.role === 'assistant')
      for (const block of message.content)
        if (block.type === 'tool-call') forbiddenCalls.add(block.id);
  }
  const sources = new Set<string>();
  const messages: Message[] = [];
  let projected = false;
  for (const message of request.messages) {
    if (
      !visible(message) ||
      (message.role === 'tool' && forbiddenCalls.has(message.toolCallId))
    ) {
      projected = true;
      continue;
    }
    if (
      message.role === 'assistant' &&
      message.content.some(
        (block) => block.type === 'tool-call' && forbiddenCalls.has(block.id),
      )
    ) {
      projected = true;
      const content = message.content.filter(
        (block) => block.type !== 'tool-call' || !forbiddenCalls.has(block.id),
      );
      if (!content.length) continue;
      messages.push({ ...message, content });
    } else messages.push(message);
    for (const source of sourcesFor(message)) sources.add(source);
  }
  const phase = request.purpose === 'compaction' ? 'compaction' : 'assistant';
  const boundary =
    request.purpose === 'session-title' ? undefined : history[phase];
  if (
    append &&
    boundary &&
    (projected || sources.size || history.inherited.size)
  )
    append({
      version: 1,
      phase,
      anchor: boundary.anchor,
      sources: [...sources],
    });
  return {
    request: projected ? { ...request, messages } : request,
    exposesSkills: sources.size > 0,
  };
}

export function needsLiveSkillProof(
  request: GenerateOptions,
  history: ReturnType<typeof readSkillHistory>,
) {
  return request.messages.some(
    (message) =>
      message.id &&
      history.byMessage
        .get(message.id)
        ?.some((source) => source !== unknownSource),
  );
}
