import { isTeamReturnVocationalToolName } from '../account-delegation-wire.js';
import { dEntryDelegatedFilePromptProof } from './model-disclosure-wire.js';
import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { accountDraftSkillRevisionPrefix } from '@allrice/contracts';
import { accountEmployeeToolUnavailable } from './native-proof.js';
import { readAccountHistoryRecord } from './team-history.js';
import {
  isNativeCompactionRecord,
  isNativeTurnAdvisory,
  repeatedAccountTool,
  skillHistoryRecord,
  type AccountToolDenial,
} from './tool-disclosure.js';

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
export { skillHistoryRecord };
const unknownSource = 'unknown';
const unconfirmedRelaySource = 'unconfirmed-relay';
const managedInstructions =
  /^<skill_content name="([a-z0-9]+(?:-[a-z0-9]+)*)">\n<skill_resources>\nResources for this skill: AllRice instruction-only Skill\n/u;
const revisionPattern = /^sha256:[a-f0-9]{64}$/u;
type Message = GenerateOptions['messages'][number];
export type SkillInputAdmission = {
  readonly messages: ReadonlySet<Message>;
  readonly ids: ReadonlySet<string>;
  readonly turn: number;
  readonly independentOfHuman: boolean;
};
type Phase = 'assistant' | 'compaction';
type Dispatch = {
  version: 1;
  phase: Phase;
  anchor: number;
  sources: string[];
  relayInputsChecked?: true;
  admitted?: AdmittedLineage;
};
type AdmittedLineage = {
  turn: number;
  ids: readonly string[];
  ordinary: readonly string[];
};
type Lineage = {
  sources: readonly string[];
  admitted?: AdmittedLineage;
  relayInputsChecked?: true;
};
type Load = {
  version: 1;
  phase: 'load';
  callId: string;
  name: string;
  revision: string;
  digest: string;
  local?: true;
};
export type SkillLoadProof = Pick<
  Load,
  'name' | 'revision' | 'digest' | 'local'
>;
type SkillLoadReceipt = SkillLoadProof & {
  assistantId: string;
  callId: string;
};
type Resource = Omit<Load, 'phase' | 'local'> & {
  phase: 'resource';
  rejected?: true;
  returnFileProofId?: string;
};
type Catalog = Pick<Load, 'version' | 'callId' | 'digest'> & {
  phase: 'catalog';
  replaySession?: Session['id'];
};
type Proof = Dispatch | Load | Resource | Catalog | AccountToolDenial;
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [skillHistoryRecord]: Proof;
  }
}
export type AppendSkillHistory = (session: Session, record: Proof) => void;

export const skillContentDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const skillScheduleCatalogDigest = (
  sessionId: string,
  content: unknown,
) => skillContentDigest(['schedule-session-catalog-v1', sessionId, content]);

export function skillHistorySource(
  name: string,
  revision: string,
  mode: 'model' | 'user',
) {
  return `${mode}:${name}:${revision}`;
}

export const returnFileHistoryPrefix = 'return-file:';

function requiresCurrentFileAuthority(source: string) {
  return (
    source === unconfirmedRelaySource ||
    source.startsWith(returnFileHistoryPrefix)
  );
}

const readManagedName = (message: Pick<Message, 'content'>) => {
  const block = message.content[0];
  if (block?.type !== 'text') return;
  // r1-exempt(own-text): 匹配 DSH 技能工具或显式调用生成的固定信封头，仅据此识别需复查授权的正文。
  return managedInstructions.exec(block.text)?.[1];
};

export function accountDraftSkillRevision(revision: string) {
  return (
    accountDraftSkillRevisionPrefix +
    createHash('sha256').update(revision).digest('hex')
  );
}

/** For the admitted first prompt, disclose a selected skill only if the
 * native pre-step actually injected that exact version into this turn. */
export function hasDraftSkillInvocations(
  messages: readonly Message[],
  messageId: string,
  expected: readonly { name: string; revision: string }[],
) {
  const anchor = messages.findIndex(
    (message) =>
      message.role === 'user' &&
      message.source?.kind === 'user' &&
      message.id === messageId,
  );
  if (anchor < 0) return false;
  const injected = new Map<string, string>();
  for (const message of messages.slice(anchor + 1)) {
    if (message.role === 'assistant') break;
    if (message.role !== 'user' || message.source?.kind !== 'skill-invocation')
      continue;
    const name = readManagedName(message);
    const source = message.source;
    if (
      name &&
      'name' in source &&
      source.name === name &&
      'allriceSkillRevision' in source &&
      typeof source.allriceSkillRevision === 'string'
    )
      injected.set(name, source.allriceSkillRevision);
  }
  return expected.every(({ name, revision }) => {
    const actual = injected.get(name);
    return (
      actual !== undefined &&
      (revision === actual || revision === accountDraftSkillRevision(actual))
    );
  });
}

const noSources: readonly string[] = [];
export const scheduleContentFields = ['title', 'prompt'] as const;
type CatalogTool =
  'list_agents' | 'schedule_list' | 'schedule_update' | 'schedule_edit';
const catalogArgumentHelp: Record<CatalogTool, string> = {
  list_agents: 'list_agents 不接受参数。请使用空对象。',
  schedule_list:
    'schedule_list 可传入空对象，也可指定 active、limit 或 offset。',
  schedule_update:
    'id 必须是当前提醒的字符串 ID。title 和 prompt 若提供必须是字符串，最多指定一种定时方式。',
  schedule_edit: '请提供当前提醒的 id，action 为 update 或 delete。',
};
function isCatalogTool(name: string): name is CatalogTool {
  return (
    name === 'list_agents' ||
    name === 'schedule_list' ||
    name === 'schedule_update' ||
    name === 'schedule_edit'
  );
}
type StoredContent = { digest: string; sources: readonly string[] };

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  const decoded: unknown =
    typeof value === 'string' ? JSON.parse(value) : value;
  if (decoded && typeof decoded === 'object' && !Array.isArray(decoded))
    return decoded as Record<string, unknown>;
}

export function emptyScheduleListArguments(value: unknown) {
  if (value === '') return true;
  try {
    const args = jsonObject(value);
    return !!args && Object.keys(args).length === 0;
  } catch {
    return false;
  }
}

export function nativeScheduleView(value: unknown) {
  if (
    value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'prompt' in value &&
    typeof value.prompt === 'string'
  )
    return value as Record<string, unknown> & {
      id: string;
      title: string;
      prompt: string;
    };
}

export function scheduleArgumentMatches(value: unknown, stored: string) {
  return typeof value === 'string' && value.trim() === stored;
}

export function isScheduleContentUpdate(
  name: string,
  args: Record<string, unknown> | undefined,
) {
  return (
    name === 'schedule_update' ||
    (name === 'schedule_edit' && args?.action === 'update')
  );
}

export function coversStoredSkill(
  current: Lineage | undefined,
  stored: StoredContent | undefined,
  text: string,
) {
  const ordinary = current?.admitted?.ordinary ?? current?.sources;
  return (
    !!stored &&
    stored.digest === skillContentDigest(text) &&
    stored.sources.every(
      (source) => source !== unknownSource && ordinary?.includes(source),
    )
  );
}

function catalogOf(message: Message) {
  if (message.role !== 'user' || !('source' in message)) return;
  const source = message.source;
  if (
    source?.kind !== 'skill-catalog' ||
    source.form !== 'catalog' ||
    !Array.isArray(source.entries) ||
    source.entries.some(
      (entry) =>
        !entry ||
        typeof entry.name !== 'string' ||
        typeof entry.description !== 'string',
    )
  )
    return;
  const revisions =
    'allriceCatalogRevisions' in source && source.allriceCatalogRevisions;
  const pins = source.entries.map(({ name }, index) => {
    const revision = Array.isArray(revisions) && revisions[index];
    if (revision === null) return null;
    return typeof revision === 'string' && revisionPattern.test(revision)
      ? skillHistorySource(name, revision, 'model')
      : unknownSource;
  });
  return { message, source, pins, revisions };
}

function trimCatalog(
  catalog: NonNullable<ReturnType<typeof catalogOf>>,
  keep: readonly boolean[],
  redactLegacy = false,
) {
  const { message, source, revisions } = catalog;
  const body = message.content[0];
  if (message.content.length !== 1 || body?.type !== 'text') return;
  // The native renderer uses one escaped line per normalized source entry.
  // Remove only corresponding lines from that existing frame.
  const lines = body.text.split('\n');
  const start = lines.indexOf('<available_skills>') + 1;
  const end = lines.indexOf('</available_skills>', start);
  const native =
    start > 0 &&
    end === start + keep.length &&
    source.entries.every(({ name }, index) =>
      lines[start + index]?.startsWith('- `' + name + '`: '),
    );
  if (!native && !redactLegacy) return;
  if (keep.every(Boolean)) return message;
  if (!keep.some(Boolean)) return;
  const entries = source.entries.filter((_, index) => keep[index]);
  const content = [
    {
      ...body,
      text: native
        ? lines
            .filter(
              (_, index) =>
                index < start || index >= end || keep[index - start],
            )
            .join('\n')
        : entries
            .map(({ name, description }) => `${name}: ${description}`)
            .join('\n'),
    },
  ];
  return message.id
    ? {
        ...message,
        id: message.id,
        source: {
          ...source,
          entries,
          ...(Array.isArray(revisions) && {
            allriceCatalogRevisions: revisions.filter(
              (_, index) => keep[index],
            ),
          }),
        },
        content,
      }
    : { role: 'user' as const, content };
}

export function redactSkillCatalog(message: Message, name: string) {
  const catalog = catalogOf(message);
  if (!catalog) return;
  if (!catalog.source.entries.some((entry) => entry.name === name))
    return message;
  return trimCatalog(
    catalog,
    catalog.source.entries.map((entry) => entry.name !== name),
    true,
  );
}

function isSkillResourceCall(name: string, args: string) {
  if (name === 'mcp__allrice__vocational_workspace_skill_read') return true;
  // The sealed Guest reads the already-published native tool name from the journal.
  if (name !== 'mcp__allrice__vocational_author_personal_skill') return false;
  try {
    return JSON.parse(args)?.operation === 'read_resource';
  } catch {
    return false;
  }
}

function isSkillResourceStatus(content: Message['content']) {
  const [block] = content;
  if (content.length !== 1 || block?.type !== 'text') return false;
  if (block.text === '{"kind":"skill-resource-stale"}') return true;
  // The authored resource parser returns fixed parameter names without
  // echoing any supplied values or resolving the resource.
  if (
    !block.text.startsWith(
      '{"kind":"skill-validation-error","code":"invalid_arguments",',
    )
  )
    return false;
  try {
    const result = JSON.parse(block.text);
    return (
      JSON.stringify(result) === block.text &&
      Object.keys(result).length === 4 &&
      result.kind === 'skill-validation-error' &&
      result.code === 'invalid_arguments' &&
      Array.isArray(result.missingFields) &&
      result.missingFields.every((field: string) =>
        ['skillName', 'resourcePath', 'resourcePin'].includes(field),
      ) &&
      Array.isArray(result.invalidFields) &&
      result.invalidFields.every((field: string) =>
        ['skillMd', 'files', 'installationId', 'changeSummary'].includes(field),
      )
    );
  } catch {
    return false;
  }
}

function mergeSources(sources: Iterable<readonly string[]>) {
  const merged = new Set<string>();
  for (const pins of sources) for (const pin of pins) merged.add(pin);
  return [...merged];
}

/** Attribute retained tool results and model-derived messages against the
 * native journal. Earlier sessions without a dispatch proof conservatively
 * inherit any managed Skill instructions they may have seen. */
const skillHistorySnapshots = new WeakMap<
  readonly SessionEvent[],
  {
    sessionId: Session['id'] | undefined;
    childStartAt: number | undefined;
    history: ReturnType<typeof indexSkillHistory>;
  }
>();

export function readSkillHistory(
  events: readonly SessionEvent[],
  sessionId?: Session['id'],
  childStartAt?: number,
) {
  const cached = skillHistorySnapshots.get(events);
  if (
    cached &&
    cached.sessionId === sessionId &&
    cached.childStartAt === childStartAt
  )
    return cached.history;
  const history = indexSkillHistory(events, sessionId, childStartAt);
  // Native full snapshots are deeply immutable and change identity on append,
  // including compaction and prune events. Mutable inspection copies are read anew.
  if (Object.isFrozen(events))
    skillHistorySnapshots.set(events, { sessionId, childStartAt, history });
  return history;
}

export function provedResourceResultLookup(
  events: readonly SessionEvent[],
  sessionId: Session['id'],
) {
  let sequences: ReadonlySet<number> | undefined;
  return (sequence: number) =>
    (sequences ??= readSkillHistory(
      events,
      sessionId,
    ).provedResourceResults).has(sequence);
}

function indexSkillHistory(
  events: readonly SessionEvent[],
  sessionId?: Session['id'],
  childStartAt?: number,
) {
  const byMessage = new Map<string, Lineage>();
  const byCall = new Map<string, Lineage>();
  const toolResults = new Map<
    number,
    { id: string; callId: string; lineage: Lineage }
  >();
  const provedResourceResults = new Set<number>();
  const loads = new Map<string, Load | Resource>();
  const skillLoads = new Map<string, SkillLoadReceipt>();
  const catalogReceipts = new Map<string, Catalog>();
  const replayableSchedules = new Map<
    string,
    { assistantId: string; digest: string }
  >();
  const catalogCorrections = new Map<
    string,
    { callId: string; tool: CatalogTool }
  >();
  const nativeCalls = new Map<
    string,
    {
      name: string;
      arguments: string;
      assistantId: string;
      turn: number;
      step: number;
    }
  >();
  const schedules = new Map<
    string,
    Partial<Record<(typeof scheduleContentFields)[number], StoredContent>>
  >();
  const labels = new Map<string, StoredContent>();
  const spawnDescriptions = new Map<string, readonly string[]>();
  const resourceCalls = new Set<string>();
  const questions = new Map<string, readonly string[]>();
  const summaries = new Map<number, { id: string; lineage: Lineage }>();
  const inherited = new Set<string>();
  const consumedRelaySources = new Set<string>();
  const inboxAnchors = new Map<string, number>();
  const relaySources = new Map<string, readonly string[]>();
  let initialChildMessage: string | undefined;
  let assistant:
    { anchor: number; turn: number; lineage?: Lineage } | undefined;
  let lastAssistantSources: readonly string[] | undefined;
  let compaction:
    | { anchor: number; turn: number | null; id: string; lineage?: Lineage }
    | undefined;

  function attach(
    id: string,
    sources: readonly string[],
    admitted?: AdmittedLineage,
  ) {
    byMessage.set(id, { sources, admitted });
    for (const source of sources) inherited.add(source);
  }
  const fallback = () => [...inherited];
  function dispatchLineage(lineage: Lineage | undefined): Lineage {
    if (!lineage) return { sources: fallback() };
    if (lineage.relayInputsChecked || !consumedRelaySources.size)
      return lineage;
    // Old Skill receipts pin the Skill projection. They don't establish
    // whether the same provider call also consumed a relay.
    return {
      ...lineage,
      sources: mergeSources([lineage.sources, [...consumedRelaySources]]),
    };
  }

  for (const event of events) {
    const relay = readAccountHistoryRecord(event);
    if (
      relay?.phase === 'relay' &&
      inboxAnchors.get(relay.messageId) === relay.anchor
    ) {
      const proof = relay.modelDisclosure;
      const ids = proof?.returnFileProofIds;
      relaySources.set(
        relay.messageId,
        proof === null
          ? noSources
          : !proof ||
              typeof proof !== 'object' ||
              Array.isArray(proof) ||
              proof.unconfirmed !== undefined ||
              (ids !== undefined &&
                (!Array.isArray(ids) ||
                  ids.some((id) => typeof id !== 'string')))
            ? [unconfirmedRelaySource]
            : (ids ?? []).map((id) => returnFileHistoryPrefix + id),
      );
      continue;
    }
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
      if (record.version !== 1 || record.phase === 'tool-denial') continue;
      if (record.phase === 'catalog') {
        if (
          typeof record.callId === 'string' &&
          typeof record.digest === 'string'
        )
          catalogReceipts.set(record.callId, record);
        continue;
      }
      if (record.phase === 'load' || record.phase === 'resource') {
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
      ) {
        const proof = record.admitted;
        const admitted =
          typeof proof?.turn === 'number' &&
          proof.turn === target.turn &&
          Array.isArray(proof.ids) &&
          proof.ids.length > 0 &&
          proof.ids.length <= 64 &&
          proof.ids.every((id) => typeof id === 'string' && id.length > 0) &&
          Array.isArray(proof.ordinary) &&
          proof.ordinary.every(
            (source) =>
              typeof source === 'string' && record.sources.includes(source),
          )
            ? proof
            : undefined;
        target.lineage = {
          sources: record.sources,
          admitted,
          ...(record.relayInputsChecked === true && {
            relayInputsChecked: true,
          }),
        };
      }
      continue;
    }
    switch (event.type) {
      case 'turn/start':
        lastAssistantSources = undefined;
        break;
      case 'step/start':
        spawnDescriptions.clear();
        assistant = { anchor: event.seq, turn: event.data.turn };
        break;
      case 'assistant/attempt':
        if (assistant) assistant.lineage = undefined;
        break;
      case 'step/end':
      case 'turn/end':
        spawnDescriptions.clear();
        assistant = undefined;
        break;
      case 'subagent/catalog': {
        const { childId, label } = event.data;
        const sources = label && spawnDescriptions.get(label);
        if (typeof label === 'string' && sources)
          labels.set(childId, { digest: skillContentDigest(label), sources });
        else if (label !== undefined) labels.delete(childId);
        break;
      }
      case 'compaction/start':
        compaction = {
          anchor: event.seq,
          turn: event.data.turn,
          id: event.data.compactionId,
        };
        break;
      case 'compaction/summary':
        if (
          compaction?.id === event.data.compactionId &&
          event.data.llmStreamCall === true
        )
          summaries.set(event.seq, {
            id: compaction.id,
            lineage: dispatchLineage(compaction.lineage),
          });
        break;
      case 'compaction/end':
        compaction = undefined;
        break;
      case 'assistant/message': {
        const lineage = dispatchLineage(assistant?.lineage);
        const { sources, admitted } = lineage;
        lastAssistantSources = sources;
        attach(event.data.message.id, sources, admitted);
        for (const block of event.data.message.content)
          if (block.type === 'tool-call') {
            byCall.set(block.id, lineage);
            loads.delete(block.id);
            catalogReceipts.delete(block.id);
            nativeCalls.set(block.id, {
              ...block,
              assistantId: event.data.message.id,
              turn: event.data.turn,
              step: event.data.step,
            });
            if (block.name === 'subagent') {
              try {
                const description = jsonObject(block.arguments)?.description;
                if (typeof description === 'string')
                  spawnDescriptions.set(description, sources);
              } catch {
                // The native call cannot produce a label from invalid JSON.
              }
            }
            if (block.name === 'ask_user_question')
              questions.set(
                block.id,
                mergeSources([questions.get(block.id) ?? noSources, sources]),
              );
            if (isSkillResourceCall(block.name, block.arguments))
              resourceCalls.add(block.id);
            else resourceCalls.delete(block.id);
          }
        break;
      }
      case 'tool/result': {
        const { message } = event.data;
        const op = event.surfaceOp;
        const previous =
          typeof op === 'object' &&
          op.op === 'replace' &&
          op.startSeq === op.endSeq &&
          event.sourceEventSeqs?.length === 1 &&
          event.sourceEventSeqs[0] === op.startSeq
            ? toolResults.get(op.startSeq)
            : undefined;
        skillLoads.delete(message.id);
        if (
          previous &&
          previous.id === message.id &&
          previous.callId === message.toolCallId
        ) {
          // The native pruner preserves message and call identity, and names
          // the exact result replaced. It changes the bytes, not their source.
          toolResults.set(event.seq, previous);
          if (typeof op === 'object' && provedResourceResults.has(op.startSeq))
            provedResourceResults.add(event.seq);
          attach(
            message.id,
            previous.lineage.sources,
            previous.lineage.admitted,
          );
          break;
        }
        const load = loads.get(message.toolCallId);
        loads.delete(message.toolCallId);
        const resource =
          resourceCalls.delete(message.toolCallId) &&
          !isSkillResourceStatus(message.content);
        const resourceProof =
          load?.phase === 'resource' &&
          (resource ||
            isTeamReturnVocationalToolName(
              nativeCalls.get(message.toolCallId)?.name ?? '',
            )) &&
          Boolean(load.rejected) === Boolean(message.isError)
            ? load
            : undefined;
        const name =
          resourceProof?.name || (!message.isError && readManagedName(message));
        const revision =
          name &&
          load?.name === name &&
          load.digest === skillContentDigest(message.content) &&
          load.revision;
        const nativeCall = nativeCalls.get(message.toolCallId);
        const catalogTool =
          nativeCall && isCatalogTool(nativeCall.name)
            ? nativeCall.name
            : undefined;
        const catalogReceipt = catalogReceipts.get(message.toolCallId);
        catalogReceipts.delete(message.toolCallId);
        const contentDigest =
          catalogReceipt && skillContentDigest(message.content);
        const catalogVerified =
          catalogReceipt &&
          (catalogTool === 'schedule_list' || catalogTool === 'schedule_edit'
            ? sessionId !== undefined &&
              (catalogReceipt.digest ===
                skillScheduleCatalogDigest(sessionId, message.content) ||
                // Old DSH returned a session-scoped list as a JSON array.
                (catalogTool === 'schedule_list' &&
                  catalogReceipt.replaySession === sessionId &&
                  catalogReceipt.digest === contentDigest &&
                  message.content.length === 1 &&
                  message.content[0]?.type === 'text' &&
                  message.content[0].text.trimStart().startsWith('[')))
            : catalogReceipt.digest === contentDigest);
        const sequence =
          event.sourceEventSeqs?.length === 1
            ? event.sourceEventSeqs[0]
            : undefined;
        const executed = sequence === undefined ? undefined : events[sequence];
        const exactCall =
          nativeCall &&
          executed?.type === 'tool/call' &&
          executed.data.callId === message.toolCallId &&
          executed.data.name === nativeCall.name &&
          executed.data.arguments === nativeCall.arguments &&
          executed.data.step === event.data.step &&
          executed.data.turn === event.data.turn;
        if (
          exactCall &&
          nativeCall.name === 'skill' &&
          nativeCall.turn === event.data.turn &&
          nativeCall.step === event.data.step &&
          !message.isError &&
          load?.phase === 'load' &&
          skillCallName(nativeCall.arguments) === load.name &&
          (load.local === true
            ? !name && load.digest === skillContentDigest(message.content)
            : Boolean(revision))
        ) {
          skillLoads.set(message.id, {
            assistantId: nativeCall.assistantId,
            callId: load.callId,
            name: load.name,
            revision: load.revision,
            digest: load.digest,
            ...(load.local === true && { local: true }),
          });
        }
        const correction =
          exactCall &&
          message.isError &&
          event.data.error?.name === 'ToolArgsError' &&
          event.data.error.code === 'INVALID_ARGS' &&
          catalogTool;
        if (correction)
          catalogCorrections.set(message.id, {
            callId: message.toolCallId,
            tool: correction,
          });
        if (
          exactCall &&
          nativeCall.name === 'schedule_list' &&
          emptyScheduleListArguments(nativeCall.arguments) &&
          !message.isError &&
          sessionId &&
          catalogReceipt?.replaySession === sessionId &&
          catalogVerified &&
          contentDigest
        )
          replayableSchedules.set(message.id, {
            assistantId: nativeCall.assistantId,
            digest: contentDigest,
          });
        const fixedDenial =
          message.isError &&
          message.content.length === 1 &&
          message.content[0]?.type === 'text' &&
          message.content[0].text ===
            'Error: ' + accountEmployeeToolUnavailable;
        const unprovenCatalog =
          catalogTool && !correction && !fixedDenial && !catalogVerified;
        const skillSources =
          name || (resource && !message.isError)
            ? [
                name && revision
                  ? skillHistorySource(name, revision, 'model')
                  : unknownSource,
              ]
            : unprovenCatalog
              ? [unknownSource]
              : noSources;
        const fileProof =
          exactCall &&
          (nativeCall.name ===
            'mcp__allrice__vocational_workspace_document_read' ||
            nativeCall.name ===
              'mcp__allrice__vocational_workspace_export_create') &&
          resourceProof?.returnFileProofId &&
          Boolean(revision) &&
          !message.isError
            ? returnFileHistoryPrefix + resourceProof.returnFileProofId
            : undefined;
        if (
          exactCall &&
          nativeCall.turn === event.data.turn &&
          nativeCall.step === event.data.step &&
          !message.isError &&
          resourceProof &&
          revision &&
          (resource || fileProof)
        )
          provedResourceResults.add(event.seq);
        const own = resourceProof?.returnFileProofId
          ? [...skillSources, fileProof ?? unknownSource]
          : skillSources;
        const call = byCall.get(message.toolCallId);
        if (
          call &&
          exactCall &&
          !message.isError &&
          nativeCall &&
          (nativeCall.name === 'schedule_create' ||
            nativeCall.name === 'schedule_update' ||
            nativeCall.name === 'schedule_edit') &&
          message.content.length === 1 &&
          message.content[0]?.type === 'text'
        ) {
          try {
            const written = nativeScheduleView(
              jsonObject(message.content[0].text),
            );
            const args = jsonObject(nativeCall.arguments);
            if (
              written &&
              args &&
              (nativeCall.name === 'schedule_create' ||
                (isScheduleContentUpdate(nativeCall.name, args) &&
                  args.id === written.id))
            ) {
              const fields = schedules.get(written.id) ?? {};
              for (const field of scheduleContentFields) {
                if (!scheduleArgumentMatches(args[field], written[field]))
                  continue;
                const digest = skillContentDigest(written[field]);
                if (fields[field]?.digest !== digest)
                  fields[field] = {
                    digest,
                    sources: call.sources,
                  };
              }
              schedules.set(written.id, fields);
            }
          } catch {
            // No payload proof is minted from an unparseable receipt.
          }
        }
        const lineage = {
          sources: mergeSources([call?.sources ?? fallback(), own]),
          admitted: call?.admitted && {
            turn: call.admitted.turn,
            ids: call.admitted.ids,
            ordinary: mergeSources([call.admitted.ordinary, own]),
          },
        };
        toolResults.set(event.seq, {
          id: message.id,
          callId: message.toolCallId,
          lineage,
        });
        attach(message.id, lineage.sources, lineage.admitted);
        break;
      }
      case 'agent/inbox/spliced':
        for (const message of event.data.inserted) {
          inboxAnchors.set(message.id, event.seq);
          relaySources.delete(message.id);
        }
        break;
      case 'user/message': {
        const message = event.data;
        const source = message.source;
        const childPrompt =
          childStartAt !== undefined &&
          event.seq >= childStartAt &&
          source.kind === 'user' &&
          !('rpcId' in source) &&
          initialChildMessage === undefined;
        if (childPrompt) initialChildMessage = message.id;
        const explicitRelay =
          source.kind === 'agent-message' || source.kind === 'subagent-settled';
        if (childPrompt || relaySources.has(message.id) || explicitRelay) {
          const sources = relaySources.get(message.id) ?? [
            unconfirmedRelaySource,
          ];
          for (const source of sources) consumedRelaySources.add(source);
          // Relay receipts attest to file provenance. Keep the existing Skill
          // checks when an explicit native relay is replayed in a later turn.
          const skillSources = explicitRelay
            ? fallback().filter(
                (source) => !requiresCurrentFileAuthority(source),
              )
            : noSources;
          attach(message.id, mergeSources([sources, skillSources]));
          inboxAnchors.delete(message.id);
          relaySources.delete(message.id);
          break;
        }
        switch (source.kind) {
          case 'skill-catalog': {
            const catalog = catalogOf(message);
            attach(
              message.id,
              catalog?.pins.filter((source) => source !== null) ?? [
                unknownSource,
              ],
            );
            break;
          }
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
            const summary = isNativeCompactionRecord(event)
              ? event.sourceEventSeqs
                  ?.map((seq) => summaries.get(seq))
                  .find((item) => item?.id === source.compactionId)
              : undefined;
            attach(
              message.id,
              summary?.lineage.sources ?? fallback(),
              summary?.lineage.admitted,
            );
            break;
          }
          case 'user': {
            const proof = dEntryDelegatedFilePromptProof(source);
            if (proof) attach(message.id, [returnFileHistoryPrefix + proof]);
            break;
          }
          case 'user-question-reply':
            // The answer packet also contains the model's original questions.
            attach(message.id, questions.get(source.callId) ?? fallback());
            break;
          case 'repeat-tool-reminder':
            // The native detailed notice quotes the repeated arguments.
            attach(message.id, lastAssistantSources ?? fallback());
            break;
          default:
            if (!isNativeTurnAdvisory(message)) attach(message.id, fallback());
        }
        break;
      }
    }
  }
  return {
    byMessage,
    questions,
    inherited,
    assistant,
    compaction,
    schedules,
    labels,
    catalogCorrections,
    replayableSchedules,
    skillLoads,
    provedResourceResults,
  };
}

function messageSources(
  message: Message,
  history: ReturnType<typeof readSkillHistory>,
): readonly string[] {
  const catalog = catalogOf(message);
  if (catalog) return catalog.pins.filter((pin) => pin !== null);
  const recorded = message.id && history.byMessage.get(message.id)?.sources;
  if (recorded) return recorded;
  const source =
    message.role === 'user' && 'source' in message ? message.source : undefined;
  if (source?.kind === 'skill-catalog') return [unknownSource];
  if (source?.kind === 'user-question-reply')
    return history.questions.get(source.callId) ?? [...history.inherited];
  if (
    source?.kind === 'repeat-tool-reminder' ||
    source?.kind === 'compact-checkpoint' ||
    source?.kind === 'goal' ||
    source?.kind === 'agent-message' ||
    source?.kind === 'subagent-settled' ||
    // The native Schedule declaration omits its input source.
    (source?.kind as string | undefined) === 'schedule'
  )
    return [...history.inherited];
  if (
    (message.role === 'tool' || source?.kind === 'skill-invocation') &&
    readManagedName(message)
  )
    return [unknownSource];
  return noSources;
}

function skillCallName(args: string) {
  try {
    return jsonObject(args)?.name;
  } catch {
    return undefined;
  }
}

export function projectSkillHistory(
  request: GenerateOptions,
  history: ReturnType<typeof readSkillHistory>,
  allowed: ReadonlySet<string>,
  append: ((proof: Dispatch) => void) | undefined,
  admission?: SkillInputAdmission,
) {
  const sourcesFor = (message: Message) => messageSources(message, history);
  const sources = new Set<string>();
  const skillLoads = new Map<string, SkillLoadReceipt>();
  const withheldSkills = new Set<string>();
  if (
    !history.inherited.size &&
    !history.catalogCorrections.size &&
    !history.skillLoads.size &&
    !request.messages.some(
      (message) =>
        (message.role === 'user' && message.source?.kind === 'skill-catalog') ||
        sourcesFor(message).length,
    )
  )
    return { request, sources, skillLoads, withheldSkills };
  function admissionsFor(message: Message): AdmittedLineage | undefined {
    if (!message.id || !admission?.ids.size) return;
    if (message.role === 'user' && admission.messages.has(message))
      return {
        turn: admission.turn,
        ids: [message.id],
        ordinary: sourcesFor(message).filter(requiresCurrentFileAuthority),
      };
    const inherited = history.byMessage.get(message.id)?.admitted;
    if (
      inherited?.turn === admission.turn &&
      inherited.ids.every((id) => admission.ids.has(id))
    ) {
      // Old dispatches may have counted a relayed file as a native input.
      // Occurrence authority cannot stand in for current file permissions.
      const independentlyChecked = sourcesFor(message).filter(
        requiresCurrentFileAuthority,
      );
      return independentlyChecked.length
        ? {
            ...inherited,
            ordinary: [...inherited.ordinary, ...independentlyChecked],
          }
        : inherited;
    }
  }
  const correctionFor = (message: Message) =>
    message.role === 'tool' && message.id
      ? history.catalogCorrections.get(message.id)
      : undefined;
  function visible(message: Message) {
    const correction = correctionFor(message);
    return (
      (!correction ||
        (message.role === 'tool' &&
          correction.callId === message.toolCallId)) &&
      (admissionsFor(message)?.ordinary ?? sourcesFor(message)).every(
        (source) => allowed.has(source),
      )
    );
  }
  // A provider can reuse a call ID on a later assistant message. Pair each
  // result with its preceding occurrence before dropping either side.
  type Pair = {
    blocked: boolean;
    scheduleList?: Message;
    skill?: { assistantId: string; arguments: string };
  };
  const pending = new Map<string, Pair>();
  const calls = new Map<Message, Map<string, Pair>>();
  const results = new Map<Message, Pair>();
  const replayable = new Set<Message>();
  const canReplaySchedule =
    !request.purpose &&
    request.tools?.some(({ name }) => name === 'schedule_list');
  for (const message of request.messages) {
    const catalog = catalogOf(message);
    catalog?.source.entries.forEach(({ name }, index) => {
      const pin = catalog.pins[index];
      if (pin === null || (pin && allowed.has(pin)))
        withheldSkills.delete(name);
      else if (pin && pin !== unknownSource) withheldSkills.add(name);
    });
    if (message.role === 'assistant') {
      const current = new Map<string, Pair>();
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue;
        const name = block.name === 'skill' && skillCallName(block.arguments);
        const pair: Pair = {
          blocked:
            !visible(message) ||
            (typeof name === 'string' && withheldSkills.has(name)),
        };
        if (block.name === 'skill' && history.skillLoads.size)
          pair.skill = { assistantId: message.id, arguments: block.arguments };
        if (
          canReplaySchedule &&
          message.source?.kind === 'model' &&
          message.content.length === 1 &&
          block.name === 'schedule_list' &&
          emptyScheduleListArguments(block.arguments)
        )
          pair.scheduleList = message;
        current.set(block.id, pair);
        pending.set(block.id, pair);
      }
      if (current.size) calls.set(message, current);
    } else if (message.role === 'tool') {
      const pair = pending.get(message.toolCallId);
      if (!pair) continue;
      pair.blocked ||= !visible(message);
      const skillLoad = message.id && history.skillLoads.get(message.id);
      if (
        skillLoad &&
        (skillLoad.callId !== message.toolCallId ||
          skillLoad.assistantId !== pair.skill?.assistantId ||
          skillCallName(pair.skill.arguments) !== skillLoad.name)
      )
        pair.blocked = true;
      const receipt = message.id && history.replayableSchedules.get(message.id);
      if (
        pair.blocked &&
        pair.scheduleList &&
        !message.isError &&
        receipt &&
        receipt.assistantId === pair.scheduleList.id &&
        receipt.digest === skillContentDigest(message.content)
      ) {
        pair.blocked = false;
        replayable.add(pair.scheduleList);
        replayable.add(message);
      }
      results.set(message, pair);
      pending.delete(message.toolCallId);
    }
  }
  const admittedInputSources = new Set<string>();
  const usedAdmissions = new Set<string>();
  let messages: Message[] | undefined;
  let withheldSkillCall = false;
  for (const [index, message] of request.messages.entries()) {
    if (message.role === 'assistant')
      withheldSkillCall = message.content.some(
        (block) =>
          block.type === 'tool-call' &&
          block.name === 'skill' &&
          calls.get(message)?.get(block.id)?.blocked,
      );
    if (replayable.has(message)) {
      // Replay only the empty read call and its exact sanitized result. Old
      // provider reasoning and the enclosing prompt still need their grants.
      messages ??= request.messages.slice(0, index);
      const block = message.content[0];
      if (message.role === 'assistant' && block?.type === 'tool-call') {
        messages.push({
          role: 'assistant',
          id: message.id,
          source: {
            kind: 'model',
            provider: message.source.provider,
            model: message.source.model,
          },
          content: [
            {
              type: 'tool-call',
              id: block.id,
              name: 'schedule_list',
              arguments: '{}',
            },
          ],
        });
      } else if (message.role === 'tool') {
        messages.push({
          id: message.id,
          role: 'tool',
          source: { kind: 'tool', callId: message.toolCallId },
          toolCallId: message.toolCallId,
          content: message.content,
          isError: false,
        });
      }
      continue;
    }
    const catalog = catalogOf(message);
    if (catalog) {
      const safe = trimCatalog(
        catalog,
        catalog.pins.map((pin) => pin === null || allowed.has(pin)),
      );
      if (safe !== message) messages ??= request.messages.slice(0, index);
      if (safe) {
        messages?.push(safe);
        for (const pin of catalog.pins)
          if (pin && allowed.has(pin)) sources.add(pin);
      }
      continue;
    }
    const pair = results.get(message);
    const receipt =
      message.role === 'tool' && message.id
        ? history.skillLoads.get(message.id)
        : undefined;
    if (
      !visible(message) ||
      pair?.blocked ||
      (receipt && !pair) ||
      (withheldSkillCall && repeatedAccountTool(message) === 'skill')
    ) {
      messages ??= request.messages.slice(0, index);
      continue;
    }
    if (
      receipt &&
      message.role === 'tool' &&
      message.id &&
      !message.isError &&
      // The Host may rewrite file locators before sending provider bytes.
      !message.content.some(
        (block) =>
          block.type === 'text' && block.text.includes('[allrice-file:v1:'),
      ) &&
      skillContentDigest(message.content) === receipt.digest
    )
      skillLoads.set(message.id, receipt);
    if (
      message.role === 'assistant' &&
      message.content.some(
        (block) =>
          block.type === 'tool-call' &&
          calls.get(message)?.get(block.id)?.blocked,
      )
    ) {
      messages ??= request.messages.slice(0, index);
      const content = message.content.filter((block) =>
        block.type === 'tool-call'
          ? !calls.get(message)?.get(block.id)?.blocked
          : !withheldSkillCall,
      );
      if (!content.length) continue;
      const { provider, model } = message.source;
      messages.push({
        ...message,
        content,
        source: { kind: 'model' as const, provider, model },
      });
    } else {
      const correction = correctionFor(message);
      if (correction && message.role === 'tool') {
        messages ??= request.messages.slice(0, index);
        messages.push({
          ...message,
          isError: true,
          content: [
            {
              type: 'text',
              text:
                '参数无效（INVALID_ARGS）。' +
                catalogArgumentHelp[correction.tool],
            },
          ],
        });
      } else messages?.push(message);
    }
    const admitted = admissionsFor(message);
    for (const source of sourcesFor(message)) {
      // The Host proves the native occurrence for this turn. Keep the input's
      // lineage in the dispatch record so later turns still recheck it.
      if (admitted && !admitted.ordinary.includes(source)) {
        admittedInputSources.add(source);
        for (const id of admitted.ids) usedAdmissions.add(id);
      } else sources.add(source);
    }
  }
  const phase = request.purpose === 'compaction' ? 'compaction' : 'assistant';
  const boundary =
    request.purpose === 'session-title' ? undefined : history[phase];
  if (
    append &&
    boundary &&
    (messages ||
      sources.size ||
      admittedInputSources.size ||
      history.inherited.size)
  )
    append({
      version: 1,
      phase,
      anchor: boundary.anchor,
      sources: [...new Set([...sources, ...admittedInputSources])],
      relayInputsChecked: true,
      // A subsequent native step can use its own tool results while the same
      // inputs are still admitted. A separate Skill-authorized source must
      // always go through its own current fence.
      ...(usedAdmissions.size &&
        admission && {
          admitted: {
            turn: admission.turn,
            ids: [...usedAdmissions],
            ordinary: [...sources],
          },
        }),
    });
  return {
    request: messages ? { ...request, messages } : request,
    sources,
    skillLoads,
    withheldSkills,
  };
}

export function needsLiveSkillProof(
  request: GenerateOptions,
  history: ReturnType<typeof readSkillHistory>,
) {
  return request.messages.some((message) =>
    messageSources(message, history).some(
      (source) =>
        source !== unknownSource && !requiresCurrentFileAuthority(source),
    ),
  );
}
