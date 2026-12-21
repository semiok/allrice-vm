import type {} from '@deepseek-ai/dsh-tool-registry-ptc';
import { inspectNativeSession } from '../native-session-observation.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DEntryModelDisclosureProof } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type {
  AssistantStreamRecord,
  ContentBlock,
  UserMessage,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-compaction';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-subagent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import type { ToolResult } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-questions';
import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import { isAccountAntCollabTool } from '../account-ant-collab.js';
import { isSubagentTool } from './registry.js';
import {
  accountHistoryRecord,
  type accountDisclosurePolicy,
  type DisclosureKind,
} from './tool-disclosure.js';
import type {
  AccountTeamToolHistory,
  TeamReturnNotice,
} from './team-lease-wire.js';

export type AccountHistoryClaims = {
  teamEpoch?: string;
  teamSubjects?: string[];
  teamReturns?: TeamHistoryReturn[];
  subagentEpoch?: string;
};

export type TeamHistoryReturn = {
  runId: string;
  preferenceRevision?: number;
  memberIds: string[];
};

export type TeamHistoryReturnProof = TeamHistoryReturn & { teamEpoch: string };

// An unproven historical source cannot authorize replay. Raw DSH history
// remains available to its owner.
export type AccountHistorySource = AccountHistoryClaims | false | undefined;
const teamMetaKey = 'allriceAccountTeamSource';
export { accountHistoryRecord };

export const accountTeamToolHistory = new AsyncLocalStorage<{
  agent: Agent;
  callId: string;
  source: AccountTeamToolHistory;
}>();
export type ActiveAccountTeamReturn = {
  claims: AccountHistoryClaims;
  notice: UserMessage;
};

export { accountHistoryCheckpoint } from './turn-facts.js';

type OfferedTools = { epoch: string; names: string[] };

export type AccountHistoryRecord =
  | {
      phase: 'assistant' | 'compaction';
      anchor: number;
      claims: AccountHistoryClaims;
      teamTools?: OfferedTools;
      subagentTools?: OfferedTools;
      protectedKinds?: readonly DisclosureKind[];
      disclosurePolicy?: typeof accountDisclosurePolicy;
      modelMemoryDigest?: string;
      referenceInputsExcluded?: true;
    }
  | {
      phase: 'relay';
      anchor: number;
      messageId: string;
      claims: AccountHistoryClaims;
      modelDisclosure?: DEntryModelDisclosureProof | null;
    };

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [accountHistoryRecord]: AccountHistoryRecord;
  }
}

export type AppendAccountHistory = (
  session: Session,
  record: AccountHistoryRecord,
) => void;
export type ReadRelayModelDisclosure = (
  sender: Session,
  outputStart?: number | { assistantSeq: number },
) => DEntryModelDisclosureProof | undefined;

export function combineAccountHistory(
  a: AccountHistorySource,
  b: AccountHistorySource,
): AccountHistorySource {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (
    !a ||
    !b ||
    (a.teamEpoch && b.teamEpoch && a.teamEpoch !== b.teamEpoch) ||
    (a.subagentEpoch && b.subagentEpoch && a.subagentEpoch !== b.subagentEpoch)
  )
    return false;
  const subjects = [
    ...new Set([...(a.teamSubjects ?? []), ...(b.teamSubjects ?? [])]),
  ];
  const returns = new Map<string, TeamHistoryReturn>();
  for (const entry of [...(a.teamReturns ?? []), ...(b.teamReturns ?? [])]) {
    const previous = returns.get(entry.runId);
    if (!previous) returns.set(entry.runId, entry);
    else {
      if (previous.preferenceRevision !== entry.preferenceRevision)
        return false;
      returns.set(entry.runId, {
        ...entry,
        memberIds: [...new Set([...previous.memberIds, ...entry.memberIds])],
      });
    }
  }
  return {
    ...a,
    ...b,
    ...(subjects.length > 0 && { teamSubjects: subjects }),
    ...(returns.size > 0 && { teamReturns: [...returns.values()] }),
  };
}

/** Catalog text can ride on proofs already present in this very step. */
export function accountHistoryCovers(
  current: AccountHistorySource,
  required: AccountHistorySource,
) {
  if (required === undefined) return true;
  if (!required || !current) return false;
  return (
    (!required.teamEpoch || required.teamEpoch === current.teamEpoch) &&
    (!required.subagentEpoch ||
      required.subagentEpoch === current.subagentEpoch) &&
    (required.teamSubjects?.every((id) => current.teamSubjects?.includes(id)) ??
      true) &&
    (required.teamReturns?.every(({ runId, preferenceRevision, memberIds }) =>
      current.teamReturns?.some(
        (report) =>
          report.runId === runId &&
          report.preferenceRevision === preferenceRevision &&
          memberIds.every((id) => report.memberIds.includes(id)),
      ),
    ) ??
      true)
  );
}

export function accountTeamResultMeta(
  value: ToolResult['meta'],
  epoch: string,
  subjects: string[] = [],
  roster = false,
) {
  return {
    ...(value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { value: value ?? null }),
    [teamMetaKey]: {
      teamEpoch: epoch,
      ...(subjects.length && { teamSubjects: subjects }),
      ...(roster && { roster: true }),
    },
  };
}

export function accountTeamResultSource(meta: ToolResult['meta']) {
  const source = isRecord(meta) ? meta[teamMetaKey] : undefined;
  return { source, claims: readClaims(source) };
}

function readClaims(value: unknown): AccountHistoryClaims | undefined {
  if (!value || typeof value !== 'object') return;
  const fields = value as Record<string, unknown>;
  const { teamEpoch, subagentEpoch, teamSubjects, teamReturns } = fields;
  function isReturn(value: unknown): value is TeamHistoryReturn {
    if (!value || typeof value !== 'object') return false;
    const { runId, preferenceRevision, memberIds } = value as Record<
      string,
      unknown
    >;
    return (
      typeof runId === 'string' &&
      (preferenceRevision === undefined ||
        (typeof preferenceRevision === 'number' &&
          Number.isSafeInteger(preferenceRevision) &&
          preferenceRevision >= 0)) &&
      Array.isArray(memberIds) &&
      memberIds.every((id) => typeof id === 'string')
    );
  }
  if (
    (teamEpoch !== undefined && typeof teamEpoch !== 'string') ||
    (subagentEpoch !== undefined && typeof subagentEpoch !== 'string') ||
    (teamSubjects !== undefined &&
      (!teamEpoch ||
        !Array.isArray(teamSubjects) ||
        !teamSubjects.every((id): id is string => typeof id === 'string'))) ||
    (teamReturns !== undefined &&
      (!teamEpoch ||
        !Array.isArray(teamReturns) ||
        !teamReturns.every(isReturn)))
  )
    return;
  return {
    ...(teamEpoch !== undefined && { teamEpoch }),
    ...(subagentEpoch !== undefined && { subagentEpoch }),
    ...(teamSubjects !== undefined && { teamSubjects }),
    ...(teamReturns !== undefined && { teamReturns }),
  };
}

export function readAccountHistoryRecord(
  event: SessionEvent,
): AccountHistoryRecord | undefined {
  const {
    type,
    ignorable,
    data,
  }: { type: string; ignorable?: true; data: unknown } = event;
  if (
    !ignorable ||
    type !== accountHistoryRecord ||
    !data ||
    typeof data !== 'object'
  )
    return;
  const {
    phase,
    anchor,
    messageId,
    claims,
    teamTools,
    subagentTools,
    modelDisclosure,
    referenceInputsExcluded,
  } = data as Record<string, unknown>;
  const parsed = readClaims(claims);
  if (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || !parsed)
    return;
  if (phase === 'relay' && typeof messageId === 'string')
    return {
      phase,
      anchor,
      messageId,
      claims: parsed,
      ...(modelDisclosure !== undefined && {
        modelDisclosure: modelDisclosure as DEntryModelDisclosureProof | null,
      }),
    };
  if (
    (phase !== 'assistant' && phase !== 'compaction') ||
    (teamTools !== undefined &&
      (phase !== 'assistant' || !isOfferedTools(teamTools))) ||
    (subagentTools !== undefined &&
      (phase !== 'assistant' || !isOfferedTools(subagentTools)))
  )
    return;
  return {
    phase,
    anchor,
    claims: parsed,
    teamTools,
    subagentTools,
    ...(referenceInputsExcluded === true && { referenceInputsExcluded }),
  };
}

export function isRetainedSessionReference(
  source: { kind: string } | undefined,
) {
  return source?.kind === 'session-reference';
}

function scopedClaims(claims: AccountHistoryClaims) {
  return claims.teamEpoch || claims.subagentEpoch ? claims : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasStreamedText(stream: readonly AssistantStreamRecord[]) {
  return stream.some(
    (event) =>
      (event.type === 'text-chunks' && event.texts.some(Boolean)) ||
      (event.type === 'chunk' &&
        event.chunk.type === 'text-delta' &&
        event.chunk.text.length > 0),
  );
}

function isOfferedTools(value: unknown): value is OfferedTools {
  return (
    isRecord(value) &&
    typeof value.epoch === 'string' &&
    Array.isArray(value.names) &&
    value.names.every((name) => typeof name === 'string')
  );
}

export function isTimedAskUserQuestionSchema(tool: unknown) {
  return (
    isRecord(tool) &&
    tool.name === 'ask_user_question' &&
    isRecord(tool.parameters) &&
    isRecord(tool.parameters.properties) &&
    'timeout' in tool.parameters.properties
  );
}

function optionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}

// The published rc.2 question fold accepts only a non-empty batch with
// typed question and option fields. It ignores unrelated argument keys.
export function hasQuestionBatch(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.questions)) return false;
  return (
    value.questions.length > 0 &&
    value.questions.every(
      (question: unknown) =>
        isRecord(question) &&
        typeof question.id === 'string' &&
        typeof question.question === 'string' &&
        optionalString(question.header) &&
        (question.multi_select === undefined ||
          typeof question.multi_select === 'boolean') &&
        (question.options === undefined ||
          (Array.isArray(question.options) &&
            question.options.every(
              (option: unknown) =>
                isRecord(option) &&
                typeof option.label === 'string' &&
                optionalString(option.description),
            ))),
    )
  );
}

export function hasLoggedQuestionBatch(argumentsText: string) {
  try {
    return hasQuestionBatch(JSON.parse(argumentsText));
  } catch {
    return false;
  }
}

export function pendingQuestion(content: readonly ContentBlock[]) {
  const block = content.find(({ type }) => type === 'text');
  try {
    return block?.type === 'text' && JSON.parse(block.text)?.pending === true;
  } catch {
    return false;
  }
}

export function hasQuestionAnswers(content: readonly ContentBlock[]) {
  const block = content.find(({ type }) => type === 'text');
  try {
    if (block?.type !== 'text') return false;
    const batch: unknown = JSON.parse(block.text);
    return (
      isRecord(batch) &&
      Array.isArray(batch.answers) &&
      batch.answers.every(
        (answer: unknown) =>
          isRecord(answer) &&
          Object.keys(answer).every(
            (key) => key === 'id' || key === 'selected' || key === 'custom',
          ) &&
          typeof answer.id === 'string' &&
          Array.isArray(answer.selected) &&
          answer.selected.every((id) => typeof id === 'string') &&
          optionalString(answer.custom),
      )
    );
  } catch {
    return false;
  }
}

type HistoryCall = {
  name: string;
  turn: number;
  step: number;
  assistantId: string;
  assistantSeq: number;
  source: AccountHistorySource;
  seq?: number;
  settled?: true;
};

function hasScopedToolHistory(name: string) {
  return isAccountAntCollabTool(name) || isSubagentTool(name);
}

export type ReadTeamReturnNotices = (
  root: SessionId,
) => readonly TeamReturnNotice[] | undefined;

function teamReturnNotice(message: UserMessage): TeamReturnNotice | undefined {
  const { source } = message;
  if (
    source.kind === 'user' &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    /^[a-f0-9]{64}$/.test(source.rpcId)
  )
    return { requestId: source.rpcId, messageId: message.id };
}

function journal(
  confirmedReturns: ReadonlySet<string> = new Set(),
  childStartAt?: number,
  originsUnconfirmed = false,
) {
  const messages = new Map<string, Exclude<AccountHistorySource, undefined>>();
  const sources = new Map<number, Exclude<AccountHistorySource, undefined>>();
  const outputSources = new Map<
    number,
    {
      source: AccountHistorySource;
      hasMessage: boolean;
      streamed: boolean;
    }
  >();
  const teamCalls = new Map<string, Map<string, AccountHistorySource>>();
  const resultOwners = new Map<string, string>();
  const rosterResults = new Map<
    string,
    { turn: number; step: number; ids: string[]; owner: string; call: string }
  >();
  const reminderSources = new Map<string, AccountHistorySource>();
  const catalog = new Map<
    string,
    { label: string; source: AccountHistorySource }
  >();
  const relays = new Map<
    string,
    { anchor: number; claims?: AccountHistoryClaims }
  >();
  const calls = new Map<string, HistoryCall[]>();
  const callsBySeq = new Map<number, HistoryCall>();
  const questions = new Map<string, { source: AccountHistorySource }>();
  const queuedAnswers = new Map<string, { source: AccountHistorySource }>();
  let lastAssistantSource: AccountHistorySource;
  let initialChildMessage: string | undefined;
  let exposure: AccountHistorySource;
  let referenceSeen = false;
  let stepAnchor: number | undefined;
  let currentStep: { turn: number; step: number } | undefined;
  let compactionAnchor: number | undefined;
  let stepProof: AccountHistoryClaims | undefined;
  let stepTeamTools: OfferedTools | undefined;
  let stepSubagentTools: OfferedTools | undefined;
  let compactionProof: AccountHistoryClaims | undefined;
  let stepReferencesExcluded = false;
  let compactionReferencesExcluded = false;
  let timedQuestions = false;
  let cursor = 0;

  function clearAttempt() {
    stepProof = undefined;
    stepTeamTools = undefined;
    stepSubagentTools = undefined;
    stepReferencesExcluded = false;
  }

  function discardEarlierRosterResults(step: { turn: number; step: number }) {
    for (const [id, receipt] of rosterResults)
      if (receipt.turn !== step.turn || receipt.step + 1 < step.step)
        rosterResults.delete(id);
  }

  function remember(id: string, seq: number, source: AccountHistorySource) {
    if (source !== undefined) {
      messages.set(id, source);
      sources.set(seq, source);
    }
  }

  function accept(event: SessionEvent) {
    if (event.seq < cursor) return;
    cursor = event.seq + 1;
    const record = readAccountHistoryRecord(event);
    if (record) {
      if (record.phase === 'assistant' && record.anchor === stepAnchor) {
        stepProof = record.claims;
        stepTeamTools = record.teamTools;
        stepSubagentTools = record.subagentTools;
        stepReferencesExcluded = record.referenceInputsExcluded === true;
      }
      if (record.phase === 'relay') {
        const received = relays.get(record.messageId);
        if (received?.anchor === record.anchor && scopedClaims(record.claims))
          received.claims = record.claims;
      }
      if (record.phase === 'compaction' && record.anchor === compactionAnchor) {
        compactionProof = record.claims;
        compactionReferencesExcluded = record.referenceInputsExcluded === true;
      }
      return;
    }
    switch (event.type) {
      case 'agent/inbox/spliced':
        for (const message of event.data.inserted) {
          const { source } = message;
          if (
            source.kind === 'agent-message' ||
            source.kind === 'subagent-settled' ||
            (childStartAt !== undefined &&
              event.seq >= childStartAt &&
              source.kind === 'user' &&
              !('rpcId' in source))
          ) {
            relays.set(message.id, { anchor: event.seq });
          } else if (source.kind === 'user-question-reply') {
            const question = questions.get(source.callId);
            if (question) queuedAnswers.set(message.id, question);
          }
        }
        break;
      case 'subagent/catalog': {
        const { childId, label } = event.data;
        if (label === undefined) break;
        // The native parent writes the catalog fact inside the spawn tool.
        // Only an exact proven assistant step can qualify the saved label.
        catalog.set(childId, {
          label,
          source:
            stepProof && stepSubagentTools
              ? combineAccountHistory(lastAssistantSource, {
                  subagentEpoch: stepSubagentTools.epoch,
                })
              : false,
        });
        break;
      }
      case 'step/start':
        stepAnchor = event.seq;
        currentStep = event.data;
        discardEarlierRosterResults(currentStep);
        clearAttempt();
        calls.clear();
        callsBySeq.clear();
        break;
      case 'compaction/start':
        compactionAnchor = event.seq;
        compactionProof = undefined;
        compactionReferencesExcluded = false;
        break;
      case 'compaction/end':
        compactionAnchor = undefined;
        compactionProof = undefined;
        compactionReferencesExcluded = false;
        break;
      case 'request/header': {
        const tools = Array.isArray(event.data.header.tools)
          ? event.data.header.tools
          : [];
        timedQuestions = tools.some(isTimedAskUserQuestionSchema);
        break;
      }
      case 'assistant/message': {
        const { message, turn, step } = event.data;
        initialChildMessage = undefined;
        const source =
          referenceSeen && !stepReferencesExcluded
            ? false
            : stepProof
              ? scopedClaims(stepProof)
              : exposure;
        lastAssistantSource = source;
        reminderSources.clear();
        outputSources.set(event.seq, {
          source,
          hasMessage: message.content.length > 0,
          streamed: hasStreamedText(event.data.stream),
        });
        for (const block of message.content) {
          if (block.type !== 'tool-call') continue;
          let matching = calls.get(block.id);
          if (!matching) calls.set(block.id, (matching = []));
          matching.push({
            name: block.name,
            turn,
            step,
            assistantId: message.id,
            assistantSeq: event.seq,
            source,
          });
        }
        remember(message.id, event.seq, source);
        exposure = combineAccountHistory(exposure, source);
        break;
      }
      case 'assistant/attempt': {
        const source =
          referenceSeen && !stepReferencesExcluded
            ? false
            : stepProof
              ? scopedClaims(stepProof)
              : exposure;
        if (hasStreamedText(event.data.stream))
          outputSources.set(event.seq, {
            source,
            hasMessage: false,
            streamed: true,
          });
        // Native retries reuse a step, including a retry with no tools offered.
        clearAttempt();
        break;
      }
      case 'tool/call': {
        const { callId, name, turn, step } = event.data;
        const call = calls
          .get(callId)
          ?.find(
            (candidate) =>
              !candidate.settled &&
              candidate.seq === undefined &&
              candidate.turn === turn &&
              candidate.step === step &&
              candidate.name === name,
          );
        if (!call) break;
        call.seq = event.seq;
        callsBySeq.set(event.seq, call);
        if (
          name === 'ask_user_question' &&
          timedQuestions &&
          hasLoggedQuestionBatch(event.data.arguments)
        )
          questions.set(callId, { source: call.source });
        break;
      }
      case 'tool/ptc-dispatch': {
        if (
          event.data.name === 'ask_user_question' &&
          !event.data.isError &&
          pendingQuestion(event.data.content) &&
          hasQuestionBatch(event.data.arguments)
        ) {
          const roots = calls
            .get(event.data.rootCallId)
            ?.filter((call) => !call.settled && call.seq !== undefined);
          questions.set(event.data.subCallId, {
            source: roots?.length === 1 ? roots[0]!.source : false,
          });
        }
        break;
      }
      case 'tool/result': {
        const { message, meta, turn, step, error } = event.data;
        const callId = message.toolCallId;
        const seq = event.sourceEventSeqs?.[0];
        const inStep = calls
          .get(callId)
          ?.filter(
            (call) => !call.settled && call.turn === turn && call.step === step,
          );
        const candidates = inStep?.filter((call) =>
          error?.code === 'TOOL_NOT_STARTED'
            ? call.seq === undefined
            : call.seq !== undefined,
        );
        // Native migrations and recovery can omit the event citation. The
        // native assistant step and its unique call ID still pair the result.
        const call =
          seq === undefined
            ? candidates?.length === 1
              ? candidates[0]
              : undefined
            : callsBySeq.get(seq);
        if (!call || !inStep?.includes(call)) {
          if (
            inStep?.some(
              (entry) =>
                hasScopedToolHistory(entry.name) || entry.source !== undefined,
            )
          ) {
            remember(message.id, event.seq, false);
            for (const entry of inStep ?? [])
              reminderSources.set(entry.name, false);
            if (error?.code !== 'TOOL_NOT_STARTED') exposure = false;
          }
          break;
        }
        call.settled = true;
        resultOwners.set(message.id, call.assistantId);
        if (
          call.name === 'ask_user_question' &&
          error?.code !== 'TOOL_OUTCOME_UNKNOWN' &&
          !pendingQuestion(message.content)
        )
          questions.delete(callId);
        let source = call.source;
        if (hasScopedToolHistory(call.name)) {
          const raw =
            call.name === DEntryDelegationToolName && isRecord(meta)
              ? meta[teamMetaKey]
              : undefined;
          const stamped = readClaims(raw);
          if (
            stamped?.teamEpoch &&
            stamped.teamSubjects &&
            isRecord(raw) &&
            raw.roster === true
          )
            rosterResults.set(message.id, {
              turn,
              step,
              ids: stamped.teamSubjects,
              owner: call.assistantId,
              call: callId,
            });
          const grant = stamped?.teamEpoch
            ? stamped
            : stepSubagentTools?.names.includes(call.name)
              ? { subagentEpoch: stepSubagentTools.epoch }
              : message.isError && stepTeamTools?.names.includes(call.name)
                ? { teamEpoch: stepTeamTools.epoch }
                : false;
          let group = teamCalls.get(call.assistantId);
          if (!group) teamCalls.set(call.assistantId, (group = new Map()));
          group.set(callId, calls.get(callId)?.length === 1 ? grant : false);
          source = combineAccountHistory(source, grant);
          // This repair receipt carries fixed native text and cannot have
          // exposed an authorization-dependent result.
          if (call.seq !== undefined || error?.code !== 'TOOL_NOT_STARTED') {
            exposure = combineAccountHistory(exposure, source);
            const combined = combineAccountHistory(
              sources.get(call.assistantSeq),
              source,
            );
            if (combined !== undefined)
              sources.set(call.assistantSeq, combined);
          }
        }
        reminderSources.set(
          call.name,
          combineAccountHistory(reminderSources.get(call.name), source),
        );
        remember(message.id, event.seq, source);
        break;
      }
      case 'user/message': {
        const { data, seq } = event;
        if (isRetainedSessionReference(data.source)) {
          referenceSeen = true;
          exposure = false;
          remember(data.id, seq, false);
          break;
        }
        if (confirmedReturns.has(data.id)) {
          // A recoverable A4 receipt still identifies the original notice
          // when a DSH migration drops an optional model provenance record.
          exposure = false;
          break;
        }
        if (data.source?.kind === 'user-question-reply') {
          const { callId } = data.source;
          const question = queuedAnswers.get(data.id);
          queuedAnswers.delete(data.id);
          if (question && questions.get(callId) === question)
            questions.delete(callId);
          const source = question ? question.source : false;
          remember(data.id, seq, source);
          exposure = combineAccountHistory(exposure, source);
        } else if (
          data.source?.kind === 'subagent-settled' ||
          data.source?.kind === 'agent-message' ||
          (childStartAt !== undefined &&
            seq >= childStartAt &&
            data.source?.kind === 'user' &&
            !('rpcId' in data.source))
        ) {
          if (data.source?.kind === 'user') {
            childStartAt = undefined;
            initialChildMessage = data.id;
          }
          const source = relays.get(data.id)?.claims ?? false;
          relays.delete(data.id);
          remember(data.id, seq, source);
          exposure = combineAccountHistory(exposure, source);
        } else if (data.source?.kind === 'repeat-tool-reminder') {
          // The native reminder names the originating tool in its notice
          // summary and can quote arguments from that tool's actual call.
          const summary =
            data.source.form === 'notice' ? (data.source.summary ?? '') : '';
          const separator = summary.lastIndexOf(' × ');
          const tool =
            separator === -1 ? undefined : summary.slice(0, separator);
          const source =
            tool && reminderSources.has(tool)
              ? reminderSources.get(tool)
              : [...reminderSources.values()].reduce(
                  combineAccountHistory,
                  lastAssistantSource,
                );
          remember(data.id, seq, source);
        } else if (data.source?.kind === 'compact-checkpoint') {
          const source =
            referenceSeen && !compactionReferencesExcluded
              ? false
              : compactionProof &&
                  event.sourceEventSeqs?.some((seq) => seq === compactionAnchor)
                ? scopedClaims(compactionProof)
                : event.sourceEventSeqs?.reduce<AccountHistorySource>(
                    (combined, seq) =>
                      combineAccountHistory(combined, sources.get(seq)),
                    undefined,
                  );
          remember(data.id, seq, source);
          exposure = combineAccountHistory(exposure, source);
        }
        break;
      }
      case 'step/end':
        stepAnchor = undefined;
        clearAttempt();
        calls.clear();
        callsBySeq.clear();
        break;
    }
  }

  return {
    accept,
    prove(
      phase: AccountHistoryRecord['phase'],
      claims: AccountHistoryClaims,
      teamTools?: OfferedTools,
      subagentTools?: OfferedTools,
    ): AccountHistoryRecord | undefined {
      if (phase === 'relay') return;
      const anchor = phase === 'assistant' ? stepAnchor : compactionAnchor;
      if (anchor === undefined) return;
      return {
        phase,
        anchor,
        claims,
        ...(teamTools && { teamTools }),
        ...(subagentTools && { subagentTools }),
        ...(referenceSeen && { referenceInputsExcluded: true }),
      };
    },
    message: (id: string | undefined) =>
      id === undefined ? undefined : messages.get(id),
    call: (assistant: string | undefined, id: string) =>
      assistant === undefined ? undefined : teamCalls.get(assistant)?.get(id),
    freshRoster(messageId: string | undefined, id: string, callId?: string) {
      if (messageId === undefined || !currentStep) return false;
      const receipt =
        callId === undefined
          ? rosterResults.get(messageId)
          : [...rosterResults.values()].find(
              ({ owner, call }) => owner === messageId && call === callId,
            );
      return (
        receipt?.turn === currentStep.turn &&
        receipt.step + 1 === currentStep.step &&
        receipt.ids.includes(id)
      );
    },
    labelSource(childId: string, label: string): AccountHistorySource {
      const row = catalog.get(childId);
      return row?.label === label ? row.source : false;
    },
    resultOwner: (id: string | undefined) =>
      id === undefined ? undefined : resultOwners.get(id),
    relayAnchor: (id: string) => relays.get(id)?.anchor,
    discardInbox(id: string) {
      relays.delete(id);
      queuedAnswers.delete(id);
    },
    assistantSource(outputStart?: number): AccountHistorySource {
      if (outputStart === undefined) return lastAssistantSource;
      let selected: { source: AccountHistorySource } | undefined;
      let streamed: AccountHistorySource;
      for (const [seq, output] of outputSources) {
        if (seq < outputStart) continue;
        if (output.hasMessage) selected = output;
        if (output.streamed)
          streamed = combineAccountHistory(streamed, output.source);
      }
      return selected ? selected.source : streamed;
    },
    get hasHistory() {
      return exposure !== undefined;
    },
    get waitingForOrigins() {
      return originsUnconfirmed;
    },
    get pendingInitialChildMessage() {
      return initialChildMessage;
    },
  };
}

export type AccountTeamHistory = ReturnType<typeof journal>;

export function observeAccountTeamHistory(
  ctx: Context,
  append: AppendAccountHistory | undefined,
  readRelay: (
    recipient: Agent,
    senderId: SessionId | undefined,
    settlement: boolean,
  ) =>
    | {
        sender: Agent;
        claims: AccountHistoryClaims;
        outputStart?: number;
      }
    | undefined,
  readReturnNotices?: ReadTeamReturnNotices,
  readRelayModelDisclosure?: ReadRelayModelDisclosure,
) {
  const sessions = new WeakMap<Session, AccountTeamHistory>();
  const primed = new WeakSet<Session>();
  const waitingForOrigins = new WeakMap<Session, SessionId>();
  const newIndex = (session: Session) =>
    journal(
      undefined,
      session.header.parentSession === undefined
        ? undefined
        : session.inheritedEventCount,
    );
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.seq === 0) {
        sessions.set(session, newIndex(session));
        primed.add(session);
      }
      sessions.get(session)?.accept(event);
    },
    { global: true },
  );
  function liveIndex(session: Session) {
    const existing = sessions.get(session);
    if (existing) return existing;
    const index = newIndex(session);
    for (const event of session.snapshotEvents()) index.accept(event);
    sessions.set(session, index);
    return index;
  }
  if (append) {
    ctx.on(
      'agent/inbox/inserted',
      ({ agent, message }) => {
        const source = message.source;
        const explicit =
          source.kind === 'agent-message' || source.kind === 'subagent-settled';
        if (
          !explicit &&
          (source.kind !== 'user' ||
            'rpcId' in source ||
            agent.session.header.parentSession === undefined)
        )
          return;
        const origin = readRelay(
          agent,
          explicit ? source.senderSessionId : undefined,
          source.kind === 'subagent-settled',
        );
        if (!origin) return;
        const claims = combineAccountHistory(
          origin.claims,
          liveIndex(origin.sender.session).assistantSource(origin.outputStart),
        );
        const anchor = liveIndex(agent.session).relayAnchor(message.id);
        if (claims && anchor !== undefined) {
          const modelDisclosure = readRelayModelDisclosure?.(
            origin.sender.session,
            origin.outputStart,
          );
          append(agent.session, {
            phase: 'relay',
            anchor,
            messageId: message.id,
            claims,
            ...(readRelayModelDisclosure && {
              modelDisclosure: modelDisclosure ?? null,
            }),
          });
        }
      },
      { global: true },
    );
    ctx.on(
      'agent/inbox/discarded',
      ({ agent, message }) => {
        sessions.get(agent.session)?.discardInbox(message.id);
      },
      { global: true },
    );
  }
  return async (
    id: SessionId,
    session: Session | undefined,
    signal: AbortSignal,
  ) => {
    const existing = session && sessions.get(session);
    if (session && existing) {
      if (primed.has(session)) return existing;
      const root = waitingForOrigins.get(session);
      if (root && !readReturnNotices?.(root)) return existing;
    }
    // Seed events do not publish on the live feed.
    const pending: SessionEvent[] = [];
    const dispose =
      session &&
      ctx.on(
        'session/event',
        (subject, event) => {
          if (subject === session) pending.push(event);
        },
        { global: true },
      );
    try {
      const restored = await inspectNativeSession(ctx, id, signal);
      signal.throwIfAborted();
      const root = restored.meta.parentSession ?? id;
      const known = readReturnNotices?.(root);
      const confirmed = restored.events.flatMap((event) => {
        const notice =
          event.type === 'user/message' && teamReturnNotice(event.data);
        if (
          notice &&
          (!known ||
            known.some(
              (origin) =>
                origin.requestId === notice.requestId &&
                origin.messageId === notice.messageId,
            ))
        )
          return [notice.messageId];
        return [];
      });
      const originsUnconfirmed = Boolean(
        readReturnNotices && !known && confirmed.length,
      );
      const index = journal(
        new Set(confirmed),
        restored.meta.parentSession === undefined
          ? undefined
          : restored.inheritedEventCount,
        originsUnconfirmed,
      );
      for (const event of restored.events) index.accept(event);
      for (const event of pending) index.accept(event);
      if (session) {
        sessions.set(session, index);
        if (originsUnconfirmed) waitingForOrigins.set(session, root);
        else {
          waitingForOrigins.delete(session);
          primed.add(session);
        }
      }
      return index;
    } finally {
      dispose?.();
    }
  };
}
