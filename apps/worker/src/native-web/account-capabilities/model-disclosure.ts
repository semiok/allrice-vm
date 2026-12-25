import { mcpDispatchSchema } from './mcp/history.js';
import {
  accountMcpDispatchRecord,
  accountMcpHistoryLimit,
  accountMcpPinKey,
  accountMcpToolRecord,
  accountMcpWire,
  isAccountMcpTool,
  type AccountMcpResultRecord,
} from './mcp/wire.js';
import {
  historicalBrandReader,
  historicalBrandSkill,
  historicalBrandTools,
  isBrandSkillCall,
} from './brand-media-wire.js';
import { isBrandHistoryMessage } from './history-projection.js';
import { inspectNativeSession } from '../native-session-observation.js';
import type {} from '@deepseek-ai/dsh-tool-registry-ptc';
import type {
  DEntryModelDisclosure,
  DEntryModelDisclosureProof,
  DEntryModelFollowCursor,
  DEntryModelLiveOpening,
  DEntryModelProjectionKey,
  DEntryModelProjectionPath,
  ModelSourceHistoryProof,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type {
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import type { Session } from '@deepseek-ai/dsh-session';
import type {
  SessionEvent,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session/types';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-tool-todo';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';
import type { z as Zod } from 'zod';
import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import {
  dEntryDelegatedFilePromptProof,
  dEntryModelDisclosureProofSchema,
  dEntryModelProjectionKeys,
  isDEntryModelProjectionKey,
  modelSourceHistoryLimit,
} from './model-disclosure-wire.js';
import {
  returnFileHistoryPrefix,
  skillContentDigest,
  skillHistoryRecord,
} from './skill-history.js';
import {
  accountTeamResultSource,
  hasLoggedQuestionBatch,
  hasQuestionAnswers,
  hasQuestionBatch,
  hasStreamedText,
  isRetainedSessionReference,
  isTimedAskUserQuestionSchema,
  pendingQuestion,
  readAccountHistoryRecord,
} from './team-history.js';
import {
  accountDisclosurePolicy,
  accountHistoryRecord,
  brandMediaHistoryKey,
  brandMediaResultSources,
  derivedFileLocator,
  hasHistoricalBrandProof,
  fileInputs,
  isEmployeeMaterialHistoryCandidate,
  readBrandMediaHistoryProof,
  repeatedAccountTool,
} from './tool-disclosure.js';

const modelDisclosureRecord = 'plugin:allrice/model-disclosure';
const reminderDisclosureRecord = 'plugin:allrice/repeat-reminder-source';
const cordisOriginal = Symbol.for('cordis.original');
const original = (session: Session): Session =>
  Reflect.get(session, cordisOriginal) ?? session;
function recordedProofSchema(z: typeof Zod) {
  return z.strictObject({
    anchor: z.int().nonnegative(),
    attemptId: z.string().min(1).optional(),
    startedAfterSeq: z.int().min(-1).optional(),
    liveLoginIds: z.array(z.uuid()).min(1).optional(),
    kind: z.enum(['assistant', 'compaction']),
    proof: dEntryModelDisclosureProofSchema(z),
    relayInputsChecked: z.literal(true).optional(),
    materialInputsChecked: z.literal(true).optional(),
    referenceInputsExcluded: z.literal(true).optional(),
  });
}
type RecordedProof = Zod.infer<ReturnType<typeof recordedProofSchema>>;

function legacyFileDispatchSchema(z: typeof Zod) {
  return z.object({
    version: z.literal(1),
    phase: z.enum(['assistant', 'compaction']),
    anchor: z.int().nonnegative(),
    sources: z.array(z.string()),
    relayInputsChecked: z.literal(true).optional(),
  });
}

function reminderDisclosureSchema(z: typeof Zod) {
  return z.strictObject({
    messageId: z.string().min(1),
    callId: z.string().min(1),
    rootCallId: z.string().min(1),
    anchor: z.int().nonnegative(),
  });
}
type ReminderDisclosure = Zod.infer<
  ReturnType<typeof reminderDisclosureSchema>
>;

function returnFileReceiptSchema(z: typeof Zod) {
  return z.object({
    version: z.literal(1),
    phase: z.literal('resource'),
    callId: z.string(),
    returnFileProofId: z.uuid(),
    digest: z.string(),
    rejected: z.literal(true).optional(),
  });
}

// These native plugins can be present in the Guest's composition without
// being Worker dependencies. Read only their journal linkage here.
const sideEffectTypes = new Set([
  'deliverables/presented',
  'job/registered',
  'job/settled',
]);
function sideEffectSchema(z: typeof Zod) {
  const job = z.object({
    jobId: z.string(),
    toolCall: z.object({ rootCallId: z.string() }).optional(),
  });
  return z.discriminatedUnion('type', [
    z.object({
      type: z.literal('deliverables/presented'),
      data: z.object({ callId: z.string() }),
    }),
    z.object({ type: z.literal('job/registered'), data: job }),
    z.object({ type: z.literal('job/settled'), data: job }),
  ]);
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [modelDisclosureRecord]: RecordedProof;
    [reminderDisclosureRecord]: ReminderDisclosure;
  }
}

type Proof = DEntryModelDisclosureProof;
type Evidence = Readonly<{
  firstBrand?: Proof['brandMedia'];
  protectsTitle?: boolean;
}> &
  (
    | Readonly<{ proof: Proof | undefined }>
    | Readonly<{ left: Evidence; right: Evidence }>
  );
type AttemptEvidence = { evidence: Evidence; liveLoginIds?: readonly string[] };
type UserMessage = Extract<SessionEvent, { type: 'user/message' }>['data'];

// An explicit empty dispatch or reply can suppress the legacy fallback.
const emptyEvidence: Evidence = { proof: undefined };
const unconfirmedProof = Object.freeze({ unconfirmed: true } as const);
const unconfirmed = evidenceOf(unconfirmedProof);

function evidenceOf(proof: Proof): Evidence {
  return {
    proof,
    firstBrand: proof.brandMedia,
    protectsTitle: Boolean(
      proof.returnFileProofIds?.length ||
      proof.mcpHistory?.length ||
      proof.materialHistory?.some(
        (source) => source.kind === 'quote' && source.derived,
      ),
    ),
  };
}

function hasEvidence(evidence: Evidence | undefined): evidence is Evidence {
  return evidence !== undefined && evidence !== emptyEvidence;
}

/** Materialize evidence for one publication read or relay. The active prefix
 * keeps the first occurrence of each proof identity, as the journal fold did.
 * Only the output maps apply serialized keys and last-value replacement. */
function readEvidence() {
  const encodings = new WeakMap<object, string>();
  function encode(value: object) {
    let key = encodings.get(value);
    if (key === undefined) {
      key = JSON.stringify(value);
      encodings.set(value, key);
    }
    return key;
  }

  function fold() {
    const visited = new WeakSet<Evidence | Proof>();
    const subjects = new Set<string>();
    const returns = new Map<
      string,
      NonNullable<Proof['teamHistoryReturns']>[number]
    >();
    const fileIds = new Set<string>();
    const materials = new Map<string, ModelSourceHistoryProof>();
    const brandSources = new Map<string, ModelSourceHistoryProof>();
    const mcpSources = new Map<
      string,
      NonNullable<Proof['mcpHistory']>[number]
    >();
    let epoch: string | undefined;
    let brand: Proof['brandMedia'];
    let output: Proof | undefined;
    let invalid = false;

    function add<T>(
      values: Map<string, T>,
      key: string,
      value: T,
      changed = !values.has(key),
    ) {
      if (changed) output = undefined;
      values.set(key, value);
    }

    return {
      extend(node: Evidence) {
        // Walk left to right without recursing down the inheritance chain.
        const pending = ['left' in node ? node.right : node];
        while (pending.length && !invalid) {
          const next = pending.pop()!;
          if ('left' in next) {
            if (visited.has(next)) continue;
            visited.add(next);
            pending.push(next.right, next.left);
            continue;
          }
          const { proof } = next;
          if (!proof || visited.has(proof)) continue;
          visited.add(proof);
          const { teamGrantEpoch, brandMedia } = proof;
          if (
            proof.unconfirmed ||
            (epoch && teamGrantEpoch && epoch !== teamGrantEpoch) ||
            (brand &&
              brandMedia &&
              (brand.rootNativeSessionId !== brandMedia.rootNativeSessionId ||
                brand.grant !== brandMedia.grant))
          ) {
            invalid = true;
            break;
          }
          if (!epoch && teamGrantEpoch) {
            epoch = teamGrantEpoch;
            output = undefined;
          }
          if (!brand && brandMedia) {
            brand = brandMedia;
            output = undefined;
          }
          for (const subject of proof.teamHistorySubjects ?? []) {
            if (!subjects.has(subject)) output = undefined;
            subjects.add(subject);
          }
          for (const report of proof.teamHistoryReturns ?? [])
            add(returns, encode(report), report);
          for (const id of proof.returnFileProofIds ?? []) {
            if (!fileIds.has(id)) output = undefined;
            fileIds.add(id);
          }
          for (const pin of proof.materialHistory ?? [])
            add(materials, encode(pin), pin);
          for (const pin of proof.mcpHistory ?? [])
            add(mcpSources, accountMcpPinKey(pin), pin);
          for (const pin of brandMedia?.sources ?? []) {
            const key = brandMediaHistoryKey(pin);
            const previous = brandSources.get(key);
            // Brand keys ignore property order. Replacing a pin can change
            // its bytes even when it occupies the same position in the map.
            add(
              brandSources,
              key,
              pin,
              previous === undefined ||
                (previous !== pin && encode(previous) !== encode(pin)),
            );
          }
          invalid =
            mcpSources.size > accountMcpHistoryLimit ||
            materials.size > modelSourceHistoryLimit ||
            brandSources.size > modelSourceHistoryLimit;
        }
        if ('left' in node) visited.add(node);
      },
      proof(): Proof {
        if (invalid) return unconfirmedProof;
        return (output ??= {
          ...(epoch && { teamGrantEpoch: epoch }),
          teamHistorySubjects: [...subjects],
          teamHistoryReturns: [...returns.values()],
          returnFileProofIds: [...fileIds],
          ...(mcpSources.size && { mcpHistory: [...mcpSources.values()] }),
          ...(materials.size && { materialHistory: [...materials.values()] }),
          ...(brand && {
            brandMedia: {
              ...brand,
              ...(brandSources.size && { sources: [...brandSources.values()] }),
            },
          }),
        });
      },
    };
  }

  const empty: Proof = {
    teamHistorySubjects: [],
    teamHistoryReturns: [],
    returnFileProofIds: [],
  };
  const joined = new WeakMap<Evidence, Proof>();
  let prefix: Evidence | undefined;
  let active: ReturnType<typeof fold> | undefined;
  return (evidence: Evidence | undefined) => {
    if (!hasEvidence(evidence)) return empty;
    if (evidence === unconfirmed) return unconfirmedProof;
    const cached = joined.get(evidence);
    if (cached) return cached;

    const suffix: Evidence[] = [];
    let base = evidence;
    while (base !== prefix) {
      suffix.push(base);
      if (!('left' in base)) break;
      base = base.left;
    }
    const state = base === prefix && active ? active : fold();
    for (let i = suffix.length - 1; i >= 0; i--) state.extend(suffix[i]!);
    const proof = state.proof();
    joined.set(evidence, proof);
    // An unrelated singleton can appear between two inherited records.
    if ('left' in evidence || !active) {
      prefix = evidence;
      active = state;
    }
    return proof;
  };
}

function withLiveLogins(proof: Proof, liveLoginIds?: readonly string[]): Proof {
  return !proof.unconfirmed && liveLoginIds?.length
    ? { ...proof, liveLoginIds: [...new Set(liveLoginIds)] }
    : proof;
}

function appendLogins(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!left?.length) return right;
  if (!right?.length || left === right) return left;
  return [...new Set([...left, ...right])];
}

function recordOrigin<K>(index: Map<K, number[]>, key: K, seq: number) {
  const origins = index.get(key);
  if (origins) origins.push(seq);
  else index.set(key, [seq]);
}
// Match the native outline fold's decision to emit a preview. Only the
// identities are needed here. The projection itself owns the visible text.
function hasPreview(
  content: readonly { type: string; text?: string }[],
  limit: number,
) {
  let length = 0;
  for (const block of content) {
    if (block.type !== 'text' || block.text === undefined) continue;
    if (
      length >= limit * 2 ||
      block.text.length > limit * 2 ||
      /\S/u.test(block.text)
    )
      return true;
    length += block.text.length + (length === 0 ? 0 : 1);
  }
  return false;
}

function settlementOutputSequences(events: readonly SessionEvent[]) {
  // The native settlement uses the last nonempty assistant message, or
  // streamed text when no committed message is available.
  const reply = events.findLast(
    (event) =>
      event.type === 'assistant/message' && event.data.message.content.length,
  );
  const sequences = reply ? [reply.seq] : [];
  for (const event of events) {
    const streamed =
      !reply &&
      (event.type === 'assistant/message' ||
        event.type === 'assistant/attempt') &&
      hasStreamedText(event.data.stream);
    // Structured output is a separate field in the native settlement.
    const structured =
      (event.type === 'tool/call' ||
        event.type === 'tool/ptc-dispatch-start') &&
      event.data.name === 'structured_output';
    if (streamed || structured) sequences.push(event.seq);
  }
  return sequences;
}

function historyIndex(
  z: typeof Zod,
  recordedProof: ReturnType<typeof recordedProofSchema>,
  legacyFileDispatch: ReturnType<typeof legacyFileDispatchSchema>,
  returnFileReceipt: ReturnType<typeof returnFileReceiptSchema>,
  reminderDisclosure: ReturnType<typeof reminderDisclosureSchema>,
  sideEffect: ReturnType<typeof sideEffectSchema>,
  readPluginRecord: typeof pluginRecordOf,
  inheritedEventCount: number,
  childStartAt: number | undefined,
  sessionId: SessionId,
) {
  const combinations = new WeakMap<Evidence, WeakMap<Evidence, Evidence>>();
  function appendEvidence(
    left: Evidence | undefined,
    right: Evidence | undefined,
  ) {
    if (!hasEvidence(left)) return right;
    if (!hasEvidence(right) || left === right) return left;
    let byRight = combinations.get(left);
    if (!byRight) {
      byRight = new WeakMap();
      combinations.set(left, byRight);
    }
    let combined = byRight.get(right);
    if (!combined) {
      combined = {
        left,
        right,
        firstBrand: left.firstBrand ?? right.firstBrand,
        protectsTitle: left.protectsTitle || right.protectsTitle,
      };
      byRight.set(right, combined);
    }
    return combined;
  }
  const bySequence = new Map<number, Evidence>();
  const internalProofSequences = new Set<number>();
  const liveLoginsBySequence = new Map<
    number,
    { logins: readonly string[]; turnStart: number | undefined }
  >();
  const byAttempt = new Map<string, AttemptEvidence>();
  const byStep = new Map<string, Evidence>();
  const calls = new Map<string, Extract<SessionEvent, { type: 'tool/call' }>>();
  const mcpReceipts = new Map<number, AccountMcpResultRecord>();
  const mcpWire = accountMcpWire(z);
  const fileReceipts = new Map<string, Zod.infer<typeof returnFileReceipt>>();
  const protectedResults = new Map<number, { id: string; callId: string }>();
  const todos: { seq: number; written?: true }[] = [];
  const outlines = new Map<
    number,
    {
      prompt?: number;
      responses: { cut: number; seq: number }[];
    }
  >();
  const children = new Map<string, number[]>();
  const activeQuestions = new Map<string, { seq: number; ask?: number }[]>();
  const settledQuestions = new Map<string, { seq: number; ask: number }[]>();
  const inbox = new Map<string, number[]>();
  const descriptors = new Set<number>();
  const turnEnds = new Map<number, number>();
  const reminders = new Map<string, number[]>();
  const reminderCalls = new Map<string, { rootCallId: string; seq: number }>();
  const reminderMessageSources = new Map<string, number>();
  const questionCalls = new Map<string, number>();
  let timedQuestions = false;
  const jobRows = new Map<string, number>();
  const pendingRelays = new Map<string, number>();
  const spliceSources = new Map<
    number,
    {
      parent: Evidence | undefined;
      parentLogins: readonly string[] | undefined;
      messages: Map<string, AttemptEvidence>;
    }
  >();
  const initialDescriptors: { seq: number; parent: Evidence | undefined }[] =
    [];
  let initialChildMessage: string | undefined;
  let childInput: AttemptEvidence | undefined;
  let consumedRelays: Evidence | undefined;
  let referenceSeen = false;
  let outlineTurn: number | undefined;
  let outlineNumber = -1;
  let outlineDraft: number | undefined;
  let lastAssistant: number | undefined;
  let turnStart: number | undefined;
  let step: Extract<SessionEvent, { type: 'step/start' }> | undefined;
  let compaction: number | undefined;
  let compactionProof: Evidence | undefined;
  let compactionCheckedRelays = false;
  let compactionReferencesExcluded = false;
  let compactionLogins: readonly string[] | undefined;
  let attemptProof: Evidence | undefined;
  let attemptCheckedRelays = false;
  let attemptReferencesExcluded = false;
  let activeOpening: string | undefined;
  let attemptMaterial: Evidence | undefined;
  let legacyTurnMaterial: Evidence | undefined;
  // Retained native records may predate the protected dispatch stamp.
  // Only the recorded projection of the next outbound prompt can clear
  // an unexplained dependency on those inputs.
  let legacyBrandHistory = false;
  let projectedBrandHistory = false;
  const adoptedMaterial = new Map<string, ModelSourceHistoryProof>();
  let attemptLogins: readonly string[] | undefined;
  let resultProof: Evidence | undefined;
  let resultLogins: readonly string[] | undefined;
  let cursor = -1;
  const stepKey = (fact: { turn: number; step: number }) =>
    `${fact.turn}/${fact.step}`;
  const attemptKey = (id: string, startedAfterSeq: number) =>
    `${id}/${startedAfterSeq}`;
  const relayInputs = () =>
    appendEvidence(childInput?.evidence, consumedRelays);
  function currentAttemptProof() {
    if (!step) return attemptProof;
    const proof = attemptCheckedRelays
      ? attemptProof
      : appendEvidence(attemptProof, relayInputs());
    return appendEvidence(
      appendEvidence(proof, attemptMaterial ?? legacyTurnMaterial),
      (referenceSeen && !attemptReferencesExcluded) ||
        (legacyBrandHistory &&
          !projectedBrandHistory &&
          !attemptProof?.firstBrand)
        ? unconfirmed
        : undefined,
    );
  }
  function rememberAdoptedMaterial(message: UserMessage, scheduled: boolean) {
    if (legacyTurnMaterial === unconfirmed) return;
    // The native loop writes user/message after claiming the input for this
    // turn. Older dispatch records may omit the material it could read.
    const locators = fileInputs(message.content, scheduled, true);
    if (!locators && scheduled) return;
    if (
      !locators ||
      locators.some(
        (pin) => pin.kind === 'quote' && derivedFileLocator(pin.encoded),
      )
    ) {
      legacyTurnMaterial = unconfirmed;
      rememberStepProof();
      return;
    }
    if (scheduled) return;
    const previous = adoptedMaterial.size;
    for (const pin of locators) {
      if (!isEmployeeMaterialHistoryCandidate([pin])) continue;
      adoptedMaterial.set(brandMediaHistoryKey(pin), pin);
      if (adoptedMaterial.size > modelSourceHistoryLimit) {
        legacyTurnMaterial = unconfirmed;
        rememberStepProof();
        return;
      }
    }
    if (adoptedMaterial.size === previous) return;
    legacyTurnMaterial = evidenceOf({
      materialHistory: [...adoptedMaterial.values()],
    });
    rememberStepProof();
  }
  function currentCompactionProof() {
    if (
      (referenceSeen && !compactionReferencesExcluded) ||
      (legacyBrandHistory &&
        !projectedBrandHistory &&
        !compactionProof?.firstBrand)
    )
      return unconfirmed;
    if (compaction === undefined || compactionCheckedRelays)
      return compactionProof;
    const relay = relayInputs();
    // An explicit empty stamp attests to an ordinary projected checkpoint.
    return hasEvidence(relay)
      ? appendEvidence(compactionProof, relay)
      : compactionProof;
  }
  function rememberStepProof() {
    if (!step) return;
    const evidence = currentAttemptProof();
    if (hasEvidence(evidence)) byStep.set(stepKey(step.data), evidence);
    else byStep.delete(stepKey(step.data));
  }
  function remember(
    seq: number,
    evidence: Evidence | undefined,
    logins?: readonly string[],
  ) {
    if (hasEvidence(evidence)) bySequence.set(seq, evidence);
    else bySequence.delete(seq);
    if (logins?.length) liveLoginsBySequence.set(seq, { logins, turnStart });
    else liveLoginsBySequence.delete(seq);
  }
  function explicitRelay(message: UserMessage, seq: number) {
    const { source } = message;
    if (source.kind === 'agent-message' || source.kind === 'subagent-settled')
      return true;
    if (
      childStartAt !== undefined &&
      seq >= childStartAt &&
      source.kind === 'user' &&
      !('rpcId' in source) &&
      (initialChildMessage === undefined || initialChildMessage === message.id)
    ) {
      initialChildMessage = message.id;
      return true;
    }
    return false;
  }
  function relaySource(messageId: string) {
    const anchor = pendingRelays.get(messageId);
    return anchor === undefined
      ? undefined
      : spliceSources.get(anchor)?.messages.get(messageId);
  }
  function jobSource(id: string): AttemptEvidence {
    const seq = jobRows.get(id);
    return seq === undefined
      ? { evidence: unconfirmed }
      : {
          evidence: bySequence.get(seq) ?? emptyEvidence,
          liveLoginIds: liveLoginsBySequence.get(seq)?.logins,
        };
  }
  function liveLoginsAt(seq: number, cut: number | undefined, delta = false) {
    if (cut === undefined || seq > cut) return;
    const origin = liveLoginsBySequence.get(seq);
    if (!origin) return;
    if (delta && seq === cut) return origin.logins;
    if (origin.turnStart === undefined) return;
    const end = turnEnds.get(origin.turnStart);
    if (end === undefined || cut < end || (delta && cut === end))
      return origin.logins;
  }
  function rememberReminderCall(
    name: string,
    callId: string,
    rootCallId: string,
    seq: number,
  ) {
    recordOrigin(reminders, name, seq);
    reminderCalls.set(callId, { rootCallId, seq });
  }
  function notificationSource(
    message: UserMessage,
  ): AttemptEvidence | undefined {
    const { source } = message;
    const forwarded = dEntryDelegatedFilePromptProof(source);
    if (forwarded)
      return { evidence: evidenceOf({ returnFileProofIds: [forwarded] }) };
    if (isRetainedSessionReference(source)) return { evidence: unconfirmed };
    if (source.kind === 'user-question-reply') {
      const ask = questionCalls.get(source.callId);
      return ask === undefined
        ? { evidence: unconfirmed }
        : {
            evidence: bySequence.get(ask) ?? emptyEvidence,
            liveLoginIds: liveLoginsBySequence.get(ask)?.logins,
          };
    }
    if ((source.kind as string) === 'tool-jobs') {
      // The bounded notice can omit the id while its summary still has a label.
      const text = message.content[0];
      const id =
        text?.type === 'text' &&
        /^background job ([^\s(]+)/u.exec(text.text)?.[1];
      return id ? jobSource(id) : { evidence: unconfirmed };
    }
    if (source.kind !== 'repeat-tool-reminder') return;
    const tool = repeatedAccountTool(message);
    const origin = reminderMessageSources.get(message.id);
    // Retained journals predate the occurrence witness. The PTC calls
    // contribute to the same native reminder chain as direct tool calls.
    const calls =
      origin !== undefined
        ? [origin]
        : (tool && reminders.get(tool)) || [...reminders.values()].flat();
    if (!calls.length) return { evidence: unconfirmed };
    let proof: Evidence | undefined;
    let logins: readonly string[] | undefined;
    for (const seq of calls) {
      proof = appendEvidence(proof, bySequence.get(seq));
      logins = appendLogins(logins, liveLoginsBySequence.get(seq)?.logins);
    }
    return { evidence: proof ?? emptyEvidence, liveLoginIds: logins };
  }
  function refreshSplice(
    seq: number,
    splice: NonNullable<ReturnType<typeof spliceSources.get>>,
  ) {
    let proof = splice.parent;
    let logins = splice.parentLogins;
    for (const source of splice.messages.values()) {
      proof = appendEvidence(proof, source.evidence);
      logins = appendLogins(logins, source.liveLoginIds);
    }
    remember(seq, proof, logins);
  }
  const titles: { seq: number; protected: boolean }[] = [];
  function originAt(
    key: DEntryModelProjectionKey,
    item: Record<string, unknown>,
    cut: number,
    path: DEntryModelProjectionPath,
    occurrence: number,
  ): readonly number[] {
    switch (key) {
      case 'title':
        return [];
      case 'todos': {
        const latest = todos.findLast((write) => write.seq <= cut);
        return latest?.written ? [latest.seq] : [];
      }
      case 'turnOutline': {
        const turn =
          typeof item.seq === 'number' ? outlines.get(item.seq) : undefined;
        const seq =
          path[1] === 'prompt'
            ? turn?.prompt
            : turn?.responses.findLast((response) => response.cut <= cut)?.seq;
        return seq === undefined ? [] : [seq];
      }
      case 'subagentCatalog':
        return typeof item.id === 'string' ? (children.get(item.id) ?? []) : [];
      case 'userQuestions': {
        if (typeof item.callId !== 'string') return [];
        if (path[1] === 'active') {
          const row = activeQuestions
            .get(item.callId)
            ?.findLast(({ seq }) => seq <= cut);
          return row?.ask === undefined ? [] : [row.ask];
        }
        const row = settledQuestions.get(item.callId)?.[occurrence];
        return row && row.seq <= cut ? [row.ask, row.seq] : [];
      }
      case 'inbox':
        if (typeof item.id === 'string') {
          const latest = inbox.get(item.id)?.findLast((seq) => seq <= cut);
          if (latest !== undefined) return [latest];
        }
        return [];
      case 'subagent':
        return typeof item.seq === 'number' && descriptors.has(item.seq)
          ? [item.seq]
          : [];
    }
  }
  function questionChanged(
    callId: string,
    seq: number,
    ask?: number,
    settled = false,
  ) {
    const origin = questionCalls.get(callId);
    if (ask !== undefined) questionCalls.set(callId, ask);
    else if (origin === undefined) return;
    else questionCalls.delete(callId);
    if (seq < inheritedEventCount) return;
    const revisions = activeQuestions.get(callId) ?? [];
    if (!activeQuestions.has(callId)) activeQuestions.set(callId, revisions);
    revisions.push({ seq, ask });
    if (settled && origin !== undefined) {
      const answers = settledQuestions.get(callId) ?? [];
      if (!settledQuestions.has(callId)) settledQuestions.set(callId, answers);
      answers.push({ seq, ask: origin });
    }
  }
  return {
    publicationEvidence(seq: number) {
      return internalProofSequences.has(seq)
        ? unconfirmed
        : bySequence.get(seq);
    },
    get hasProtectedHistory() {
      return bySequence.size > 0;
    },
    get hasProtectedRelayInput() {
      return hasEvidence(childInput?.evidence) || hasEvidence(consumedRelays);
    },
    get hasLegacyMaterialInput() {
      return hasEvidence(legacyTurnMaterial);
    },
    get hasRetainedSessionReference() {
      return referenceSeen;
    },
    liveLogins(seq: number) {
      return liveLoginsBySequence.get(seq)?.logins;
    },
    liveLoginsAt,
    job: jobSource,
    reminderCall(callId: string, rootCallId: string) {
      const origin = reminderCalls.get(callId);
      if (origin && origin.rootCallId === rootCallId) return origin.seq;
    },
    relay(settlementSequences?: readonly number[]) {
      const sequences =
        settlementSequences ??
        (lastAssistant === undefined ? [] : [lastAssistant]);
      let proof =
        settlementSequences === undefined
          ? (resultProof ?? currentAttemptProof())
          : undefined;
      let logins =
        settlementSequences === undefined
          ? (resultLogins ?? attemptLogins)
          : undefined;
      for (const seq of sequences) {
        proof = appendEvidence(proof, bySequence.get(seq));
        logins = appendLogins(logins, liveLoginsBySequence.get(seq)?.logins);
      }
      return hasEvidence(proof) || logins?.length
        ? withLiveLogins(readEvidence()(proof), logins)
        : undefined;
    },
    projection(
      key: DEntryModelProjectionKey,
      item: Record<string, unknown>,
      cut: number | undefined,
      liveThrough: number | undefined,
      delta: boolean,
      path: DEntryModelProjectionPath,
      occurrence: number,
    ): AttemptEvidence {
      if (key === 'title') {
        const title = titles.findLast(({ seq }) => seq <= (cut ?? cursor));
        return { evidence: title?.protected ? unconfirmed : emptyEvidence };
      }
      if (cut === undefined || cut > cursor) return { evidence: unconfirmed };
      const origins = originAt(key, item, cut, path, occurrence).filter(
        (seq) => seq <= cut,
      );
      if (!origins.length) return { evidence: unconfirmed };
      let evidence: Evidence | undefined;
      let liveLoginIds: readonly string[] | undefined;
      for (const seq of origins) {
        const itemSource =
          key === 'inbox' && typeof item.id === 'string'
            ? spliceSources.get(seq)?.messages.get(item.id)
            : undefined;
        evidence = appendEvidence(
          evidence,
          itemSource ? itemSource.evidence : bySequence.get(seq),
        );
        const origin = liveLoginsAt(seq, liveThrough, delta);
        if (origin)
          liveLoginIds = appendLogins(
            liveLoginIds,
            itemSource ? itemSource.liveLoginIds : origin,
          );
      }
      return { evidence: evidence ?? emptyEvidence, liveLoginIds };
    },
    attempt(attempt: DEntryModelLiveOpening): AttemptEvidence | undefined {
      const key = attemptKey(attempt.attemptId, attempt.startedAfterSeq);
      const existing = byAttempt.get(key);
      if (existing) return existing;
      const evidence = byStep.get(stepKey(attempt));
      const legacy = evidence && { evidence };
      if (legacy) byAttempt.set(key, legacy);
      return legacy;
    },
    accept(event: SessionEvent) {
      if (event.seq <= cursor) return;
      if (cursor < inheritedEventCount && event.seq >= inheritedEventCount) {
        // The native question projection starts afresh at the fork cut.
        // Prefix calls still carry journal provenance within the prefix.
        questionCalls.clear();
        timedQuestions = false;
      }
      cursor = event.seq;
      if (event.type === 'step/start') {
        if (step) byStep.delete(stepKey(step.data));
        step = event;
        attemptProof = undefined;
        attemptCheckedRelays = false;
        attemptReferencesExcluded = false;
        activeOpening = undefined;
        attemptMaterial = undefined;
        rememberStepProof();
        resultProof = undefined;
        attemptLogins = resultLogins = undefined;
        calls.clear();
        mcpReceipts.clear();
        fileReceipts.clear();
        reminderCalls.clear();
        return;
      }
      if (event.type === 'compaction/start') {
        compaction = event.seq;
        compactionProof = undefined;
        compactionCheckedRelays = false;
        compactionReferencesExcluded = false;
        compactionLogins = undefined;
        return;
      }

      // Private envelopes never reach the browser. Keep this marker
      // separate from the lineage used to authorize their derived output.
      const eventType: string = event.type;
      if (
        eventType === accountMcpDispatchRecord ||
        eventType === accountMcpToolRecord ||
        eventType === modelDisclosureRecord ||
        eventType === accountHistoryRecord
      )
        internalProofSequences.add(event.seq);
      const record = readPluginRecord(event);
      if (record?.type === accountMcpToolRecord) {
        const receipt = mcpWire.record.safeParse(record.data).data;
        const registered = receipt && calls.get(receipt.callId);
        if (
          receipt &&
          registered?.seq === receipt.sequence &&
          registered.data.name === receipt.name
        )
          mcpReceipts.set(receipt.sequence, receipt);
        return;
      }
      if (record?.type === accountMcpDispatchRecord) {
        const stamp = mcpDispatchSchema(z).safeParse(record.data);
        if (stamp.success && stamp.data.pins.length) {
          const { anchor, kind, pins } = stamp.data;
          const evidence = evidenceOf({ mcpHistory: pins });
          if (kind === 'assistant' && step?.seq === anchor) {
            attemptProof = appendEvidence(attemptProof, evidence);
            rememberStepProof();
            if (activeOpening)
              byAttempt.set(activeOpening, {
                evidence: currentAttemptProof() ?? emptyEvidence,
                liveLoginIds: attemptLogins,
              });
          } else if (kind === 'compaction' && compaction === anchor) {
            compactionProof = appendEvidence(compactionProof, evidence);
          }
        }
        return;
      }
      if (record?.type === reminderDisclosureRecord) {
        const parsed = reminderDisclosure.safeParse(record.data);
        if (parsed.success) {
          const { callId, rootCallId, messageId, anchor } = parsed.data;
          const origin = reminderCalls.get(callId);
          if (origin?.seq === anchor && origin.rootCallId === rootCallId)
            reminderMessageSources.set(messageId, anchor);
        }
        return;
      }
      if (record?.type === modelDisclosureRecord) {
        const parsed = recordedProof.safeParse(record.data);
        if (!parsed.success) return;
        const {
          anchor,
          attemptId,
          startedAfterSeq,
          liveLoginIds,
          kind,
          proof,
          relayInputsChecked,
          materialInputsChecked,
          referenceInputsExcluded,
        } = parsed.data;
        const evidence =
          proof.teamGrantEpoch ||
          proof.teamHistorySubjects?.length ||
          proof.teamHistoryReturns?.length ||
          proof.returnFileProofIds?.length ||
          proof.mcpHistory?.length ||
          proof.materialHistory?.length ||
          proof.brandMedia ||
          proof.unconfirmed
            ? evidenceOf(proof)
            : emptyEvidence;
        if (kind === 'compaction' && anchor === compaction) {
          compactionCheckedRelays ||= relayInputsChecked === true;
          compactionReferencesExcluded ||= referenceInputsExcluded === true;
          compactionProof = appendEvidence(compactionProof, evidence);
          compactionLogins = liveLoginIds;
        } else if (kind === 'assistant' && step && step.seq === anchor) {
          const opening =
            attemptId && startedAfterSeq !== undefined
              ? attemptKey(attemptId, startedAfterSeq)
              : undefined;
          if (materialInputsChecked) {
            if (!opening || (activeOpening && opening !== activeOpening))
              return;
            activeOpening = opening;
            attemptMaterial = evidence;
            attemptLogins = appendLogins(attemptLogins, liveLoginIds);
          } else {
            if (opening && opening !== activeOpening) {
              activeOpening = opening;
              attemptMaterial = undefined;
              attemptReferencesExcluded = false;
            }
            attemptProof = appendEvidence(attemptProof, evidence);
            attemptLogins = liveLoginIds;
          }
          attemptCheckedRelays ||= relayInputsChecked === true;
          attemptReferencesExcluded ||= referenceInputsExcluded === true;
          rememberStepProof();
          if (opening)
            byAttempt.set(opening, {
              evidence: currentAttemptProof() ?? emptyEvidence,
              liveLoginIds: attemptLogins,
            });
        }
        return;
      }
      if (record?.type === skillHistoryRecord) {
        const resource = returnFileReceipt.safeParse(record.data);
        if (resource.success && calls.has(resource.data.callId)) {
          fileReceipts.set(resource.data.callId, resource.data);
          return;
        }
        const dispatch = legacyFileDispatch.safeParse(record.data);
        if (!dispatch.success) return;
        const { phase, anchor, sources, relayInputsChecked } = dispatch.data;
        const returnFileProofIds = sources.flatMap((source) =>
          source.startsWith(returnFileHistoryPrefix)
            ? [source.slice(returnFileHistoryPrefix.length)]
            : [],
        );
        const parsed = returnFileProofIds.length
          ? recordedProof.shape.proof.safeParse({ returnFileProofIds })
          : undefined;
        const evidence = parsed?.success
          ? evidenceOf(parsed.data)
          : parsed && unconfirmed;
        if (phase === 'compaction' && anchor === compaction) {
          compactionCheckedRelays ||= relayInputsChecked === true;
          compactionProof = appendEvidence(compactionProof, evidence);
        } else if (phase === 'assistant' && step && anchor === step.seq) {
          attemptCheckedRelays ||= relayInputsChecked === true;
          attemptProof = appendEvidence(attemptProof, evidence);
          rememberStepProof();
        }
        return;
      }
      const earlier = readAccountHistoryRecord(event);
      if (earlier) {
        const { anchor, claims, phase } = earlier;
        if (phase === 'relay') {
          const splice = spliceSources.get(anchor);
          if (!splice || pendingRelays.get(earlier.messageId) !== anchor)
            return;
          const relay = recordedProof.shape.proof.safeParse(
            earlier.modelDisclosure,
          );
          const business = recordedProof.shape.proof.safeParse({
            teamGrantEpoch: claims.teamEpoch,
            teamHistorySubjects: claims.teamSubjects,
            teamHistoryReturns: claims.teamReturns,
          });
          const { liveLoginIds, ...upstream } = relay.data ?? {};
          let evidence: Evidence = claims.teamEpoch
            ? business.success
              ? evidenceOf(business.data)
              : unconfirmed
            : emptyEvidence;
          // Older stamps establish the sender and Team grant but cannot
          // attest that the sender did not consume a protected file.
          if (earlier.modelDisclosure !== null && !relay.success)
            evidence = unconfirmed;
          else if (
            upstream.unconfirmed ||
            upstream.teamGrantEpoch ||
            upstream.returnFileProofIds?.length ||
            upstream.mcpHistory?.length ||
            upstream.materialHistory?.length ||
            upstream.brandMedia
          )
            evidence = appendEvidence(evidence, evidenceOf(upstream))!;
          const proof = {
            evidence: appendEvidence(splice.parent, evidence) ?? emptyEvidence,
            liveLoginIds: appendLogins(splice.parentLogins, liveLoginIds),
          };
          splice.messages.set(earlier.messageId, proof);
          refreshSplice(anchor, splice);
          if (earlier.messageId === initialChildMessage) {
            childInput = proof;
            rememberStepProof();
            for (const descriptor of initialDescriptors)
              remember(
                descriptor.seq,
                appendEvidence(descriptor.parent, evidence),
                liveLoginIds,
              );
          }
          return;
        }
        const data =
          record?.type === accountHistoryRecord
            ? (record.data as Record<string, unknown>)
            : undefined;
        const legacy =
          data?.disclosurePolicy === accountDisclosurePolicy
            ? data.brandMediaGrant
            : undefined;
        const selected =
          legacy &&
          typeof legacy === 'object' &&
          'version' in legacy &&
          legacy.version === 1 &&
          'grant' in legacy &&
          legacy.grant === null &&
          'human' in legacy &&
          legacy.human === true &&
          'history' in legacy &&
          Array.isArray(legacy.history) &&
          legacy.history.length
            ? legacy.history
            : undefined;
        const legacyPins = selected?.flatMap(
          (pin: unknown) => readBrandMediaHistoryProof(pin) ?? [],
        );
        const materialHistory =
          legacyPins?.length &&
          legacyPins.length === selected?.length &&
          isEmployeeMaterialHistoryCandidate(legacyPins) &&
          legacy &&
          typeof legacy === 'object' &&
          'sessionId' in legacy &&
          legacy.sessionId === sessionId
            ? legacyPins
            : undefined;
        const knownBrand = (
          phase === 'compaction' ? compactionProof : attemptProof
        )?.firstBrand;
        const unprovedBrand = !knownBrand && hasHistoricalBrandProof(legacy);
        if (unprovedBrand) legacyBrandHistory = true;
        if (
          data?.disclosurePolicy === accountDisclosurePolicy &&
          Array.isArray(data.protectedKinds) &&
          data.protectedKinds.includes('brand-media') &&
          (phase === 'assistant' ? step?.seq === anchor : compaction === anchor)
        ) {
          projectedBrandHistory = !unprovedBrand;
          rememberStepProof();
        }
        if (
          !claims?.teamSubjects?.length &&
          !claims?.teamReturns?.length &&
          !selected &&
          !unprovedBrand
        )
          return;
        const parsed = recordedProof.shape.proof.safeParse({
          teamGrantEpoch: claims.teamEpoch,
          teamHistorySubjects: claims.teamSubjects,
          teamHistoryReturns: claims.teamReturns,
          ...(materialHistory && { materialHistory }),
          ...((unprovedBrand || (selected && !materialHistory)) && {
            unconfirmed: true as const,
          }),
        });
        const proof = parsed.success ? evidenceOf(parsed.data) : unconfirmed;
        if (phase === 'compaction' && anchor === compaction) {
          compactionProof = appendEvidence(compactionProof, proof);
        } else if (phase === 'assistant' && step && step.seq === anchor) {
          attemptProof = appendEvidence(attemptProof, proof);
          rememberStepProof();
        }
        return;
      }

      const parentProof = event.sourceEventSeqs?.reduce<Evidence | undefined>(
        (proof, seq) => appendEvidence(proof, bySequence.get(seq)),
        undefined,
      );
      const parentLogins = event.sourceEventSeqs?.reduce<
        readonly string[] | undefined
      >((logins, seq) => {
        const parent = liveLoginsBySequence.get(seq);
        return turnStart !== undefined && parent?.turnStart === turnStart
          ? appendLogins(logins, parent.logins)
          : logins;
      }, undefined);
      function inheritResult() {
        remember(
          event.seq,
          appendEvidence(parentProof, resultProof ?? currentAttemptProof()),
          appendLogins(parentLogins, resultLogins ?? attemptLogins),
        );
      }
      switch (event.type) {
        case 'session/title': {
          let proof = parentProof;
          for (const seq of event.data.messageSeqs ?? [])
            proof = appendEvidence(proof, bySequence.get(seq));
          const protectedTitle =
            event.data.source?.kind !== 'user' && Boolean(proof?.protectsTitle);
          titles.push({ seq: event.seq, protected: protectedTitle });
          remember(
            event.seq,
            protectedTitle ? unconfirmed : proof,
            parentLogins,
          );
          break;
        }
        case 'request/header': {
          const tools = event.data.header.tools;
          timedQuestions =
            Array.isArray(tools) && tools.some(isTimedAskUserQuestionSchema);
          remember(event.seq, parentProof, parentLogins);
          break;
        }
        case 'assistant/message':
        case 'assistant/attempt': {
          if (!step || stepKey(event.data) !== stepKey(step.data)) break;
          if (
            event.type === 'assistant/message' &&
            isBrandHistoryMessage(event.data.message) &&
            !attemptProof?.firstBrand
          ) {
            legacyBrandHistory = true;
            projectedBrandHistory = false;
          }
          remember(
            event.seq,
            appendEvidence(parentProof, currentAttemptProof()),
            appendLogins(parentLogins, attemptLogins),
          );
          const committed = event.type === 'assistant/message';
          if (committed) {
            lastAssistant = event.seq;
            if (
              outlineTurn !== undefined &&
              hasPreview(event.data.message.content, 120)
            )
              outlineDraft = event.seq;
          }
          // An ordinary committed reply has an empty result proof. Keep
          // that verdict through its tool calls and any subsequent relay.
          resultProof = committed
            ? (bySequence.get(event.seq) ?? emptyEvidence)
            : undefined;
          resultLogins = committed
            ? liveLoginsBySequence.get(event.seq)?.logins
            : undefined;
          attemptProof = undefined;
          attemptCheckedRelays = false;
          attemptLogins = undefined;
          byStep.delete(stepKey(step.data));
          break;
        }
        case 'tool/call': {
          if (!step || stepKey(event.data) !== stepKey(step.data)) break;
          calls.set(event.data.callId, event);
          inheritResult();
          rememberReminderCall(
            event.data.name,
            event.data.callId,
            event.data.callId,
            event.seq,
          );
          if (
            timedQuestions &&
            event.data.name === 'ask_user_question' &&
            hasLoggedQuestionBatch(event.data.arguments)
          )
            questionChanged(event.data.callId, event.seq, event.seq);
          break;
        }
        case 'tool/result': {
          const { message, meta } = event.data;
          const { surfaceOp, sourceEventSeqs } = event;
          const replacedSeq =
            typeof surfaceOp === 'object' &&
            surfaceOp.op === 'replace' &&
            surfaceOp.startSeq === surfaceOp.endSeq &&
            sourceEventSeqs?.length === 1 &&
            sourceEventSeqs[0] === surfaceOp.startSeq
              ? surfaceOp.startSeq
              : undefined;
          const replaced =
            replacedSeq === undefined
              ? undefined
              : protectedResults.get(replacedSeq);
          if (
            replacedSeq !== undefined &&
            replaced &&
            replaced.id === message.id &&
            replaced.callId === message.toolCallId &&
            (parentProof || liveLoginsBySequence.has(replacedSeq))
          ) {
            protectedResults.set(event.seq, replaced);
            // A tool result rewritten during its original turn is still
            // in flight. A later turn can prune completed history under
            // its current business permissions.
            const prior = liveLoginsBySequence.get(replacedSeq);
            remember(
              event.seq,
              parentProof,
              turnStart !== undefined && prior?.turnStart === turnStart
                ? prior.logins
                : undefined,
            );
            break;
          }
          const call = calls.get(message.toolCallId);
          const currentCall =
            call && stepKey(event.data) === stepKey(call.data);
          let proof = appendEvidence(
            parentProof,
            currentCall ? bySequence.get(call.seq) : undefined,
          );
          if (
            currentCall &&
            !message.isError &&
            (historicalBrandTools.some((name) => name === call.data.name) ||
              isBrandSkillCall(
                call.data.name,
                call.data.arguments,
                historicalBrandSkill,
              ))
          ) {
            const brand = proof?.firstBrand;
            const sources =
              call.data.name === historicalBrandReader
                ? brandMediaResultSources(message.content)
                : [];
            proof = appendEvidence(
              proof,
              brand && sources && sources.length <= modelSourceHistoryLimit
                ? evidenceOf({
                    brandMedia: {
                      ...brand,
                      ...(sources.length && { sources }),
                    },
                  })
                : unconfirmed,
            );
          }
          if (
            currentCall &&
            !message.isError &&
            isAccountMcpTool(call.data.name) &&
            !call.data.name.endsWith('__load_tools')
          ) {
            const receipt = mcpReceipts.get(call.seq);
            const mcp =
              receipt && event.sourceEventSeqs?.includes(call.seq)
                ? receipt.pin
                : undefined;
            proof = appendEvidence(
              proof,
              mcp && call.data.name.startsWith(`mcp__${mcp.appKey}__`)
                ? evidenceOf({ mcpHistory: [mcp] })
                : unconfirmed,
            );
          }
          const team = accountTeamResultSource(meta);
          if (team.source !== undefined) {
            const parsed =
              currentCall &&
              call.data.name === DEntryDelegationToolName &&
              team.claims?.teamEpoch
                ? recordedProof.shape.proof.safeParse({
                    teamGrantEpoch: team.claims.teamEpoch,
                    teamHistorySubjects: team.claims.teamSubjects,
                  })
                : undefined;
            proof = appendEvidence(
              proof,
              parsed?.success ? evidenceOf(parsed.data) : unconfirmed,
            );
          }
          const file = fileReceipts.get(message.toolCallId);
          if (file && !message.isError && !file.rejected) {
            const verified =
              currentCall &&
              (call.data.name ===
                'mcp__allrice__vocational_workspace_document_read' ||
                call.data.name ===
                  'mcp__allrice__vocational_workspace_export_create') &&
              file.digest === skillContentDigest(message.content);
            proof = appendEvidence(
              proof,
              verified
                ? evidenceOf({ returnFileProofIds: [file.returnFileProofId] })
                : unconfirmed,
            );
          }
          fileReceipts.delete(message.toolCallId);
          if (
            questionCalls.has(message.toolCallId) &&
            !pendingQuestion(message.content) &&
            event.data.error?.code !== 'TOOL_OUTCOME_UNKNOWN'
          )
            questionChanged(
              message.toolCallId,
              event.seq,
              undefined,
              event.data.error === undefined &&
                message.isError !== true &&
                hasQuestionAnswers(message.content),
            );
          const callLogins = currentCall
            ? liveLoginsBySequence.get(call.seq)?.logins
            : undefined;
          if (
            hasEvidence(proof) ||
            callLogins?.length ||
            parentLogins?.length
          ) {
            protectedResults.set(event.seq, {
              id: message.id,
              callId: message.toolCallId,
            });
          }
          remember(event.seq, proof, appendLogins(parentLogins, callLogins));
          break;
        }
        case 'turn/start':
          turnStart = event.seq;
          adoptedMaterial.clear();
          legacyTurnMaterial = undefined;
          todos.push({ seq: event.seq });
          if (event.data.turn > outlineNumber) {
            outlineTurn = event.seq;
            outlineNumber = event.data.turn;
            outlines.set(outlineTurn, { responses: [] });
            outlineDraft = undefined;
          }
          break;
        case 'turn/end':
          if (turnStart !== undefined) turnEnds.set(turnStart, event.seq);
          if (outlineTurn !== undefined && outlineDraft !== undefined)
            outlines
              .get(outlineTurn)
              ?.responses.push({ cut: event.seq, seq: outlineDraft });
          outlineDraft = undefined;
          turnStart = undefined;
          remember(event.seq, parentProof);
          break;
        case 'todo/write':
          inheritResult();
          todos.push({ seq: event.seq, written: true });
          break;
        case 'tool/ptc-dispatch-start':
        case 'tool/ptc-dispatch': {
          const call = calls.get(event.data.rootCallId);
          if (call) {
            remember(
              event.seq,
              appendEvidence(parentProof, bySequence.get(call.seq)),
              appendLogins(
                parentLogins,
                liveLoginsBySequence.get(call.seq)?.logins,
              ),
            );
          } else inheritResult();
          if (!reminderCalls.has(event.data.subCallId))
            rememberReminderCall(
              event.data.name,
              event.data.subCallId,
              event.data.rootCallId,
              event.seq,
            );
          if (
            event.type === 'tool/ptc-dispatch' &&
            event.data.name === 'ask_user_question' &&
            !event.data.isError &&
            pendingQuestion(event.data.content) &&
            hasQuestionBatch(event.data.arguments)
          ) {
            questionChanged(event.data.subCallId, event.seq, event.seq);
          }
          break;
        }
        case 'subagent/catalog':
          inheritResult();
          recordOrigin(children, event.data.childId, event.seq);
          break;
        case 'subagent/descriptor':
          descriptors.add(event.seq);
          if (childStartAt !== undefined && event.seq >= childStartAt) {
            initialDescriptors.push({ seq: event.seq, parent: parentProof });
            remember(
              event.seq,
              appendEvidence(parentProof, childInput?.evidence ?? unconfirmed),
              childInput?.liveLoginIds,
            );
          } else remember(event.seq, parentProof, parentLogins);
          break;
        case 'agent/inbox/spliced': {
          const splice = {
            parent: parentProof,
            parentLogins,
            messages: new Map<string, AttemptEvidence>(),
          };
          for (const message of event.data.inserted) {
            recordOrigin(inbox, message.id, event.seq);
            let evidence: Evidence | undefined;
            let liveLoginIds: readonly string[] | undefined;
            if (explicitRelay(message, event.seq)) {
              pendingRelays.set(message.id, event.seq);
              evidence = unconfirmed;
            } else {
              const notice = notificationSource(message);
              evidence = notice?.evidence;
              liveLoginIds = notice?.liveLoginIds;
            }
            reminderMessageSources.delete(message.id);
            splice.messages.set(message.id, {
              evidence: appendEvidence(parentProof, evidence) ?? emptyEvidence,
              liveLoginIds: appendLogins(parentLogins, liveLoginIds),
            });
          }
          if (splice.messages.size) spliceSources.set(event.seq, splice);
          refreshSplice(event.seq, splice);
          break;
        }
        case 'approval/asked':
          if (event.data.callId && calls.has(event.data.callId)) {
            const origin = calls.get(event.data.callId)!.seq;
            remember(
              event.seq,
              appendEvidence(parentProof, bySequence.get(origin)),
              appendLogins(
                parentLogins,
                liveLoginsBySequence.get(origin)?.logins,
              ),
            );
          } else inheritResult();
          break;
        case 'step/end': {
          if (step) byStep.delete(stepKey(step.data));
          step = attemptProof = resultProof = undefined;
          attemptLogins = resultLogins = undefined;
          break;
        }
        case 'compaction/summary': {
          let evidence = currentCompactionProof();
          if (!compactionProof && !compactionCheckedRelays)
            for (const seq of event.data.shadowedSeqs ?? [])
              evidence = appendEvidence(evidence, bySequence.get(seq));
          remember(event.seq, evidence, compactionLogins);
          break;
        }
        case 'compaction/end': {
          compaction = undefined;
          compactionProof = undefined;
          compactionLogins = undefined;
          break;
        }
        case 'user/message': {
          const { source, id } = event.data;
          if (isRetainedSessionReference(source)) {
            referenceSeen = true;
            remember(event.seq, unconfirmed);
            rememberStepProof();
            break;
          }
          const relayed = explicitRelay(event.data, event.seq);
          const exactCompaction =
            source.kind === 'compact-checkpoint' &&
            compaction !== undefined &&
            event.sourceEventSeqs?.some((seq) => seq === compaction)
              ? currentCompactionProof()
              : undefined;
          let proof = exactCompaction ?? parentProof;
          let logins = exactCompaction ? compactionLogins : parentLogins;
          const inputKind: string = source.kind;
          if (
            turnStart !== undefined &&
            !relayed &&
            (inputKind === 'user' || inputKind === 'schedule')
          )
            rememberAdoptedMaterial(event.data, inputKind === 'schedule');
          if (source.kind === 'user') {
            reminders.clear();
            const outline =
              outlineTurn === undefined ? undefined : outlines.get(outlineTurn);
            if (
              outline &&
              outline.prompt === undefined &&
              hasPreview(event.data.content, 50)
            )
              outline.prompt = event.seq;
          }
          if (relayed) {
            const relay = relaySource(id);
            if (initialChildMessage === id && childInput === undefined)
              childInput = relay ?? { evidence: unconfirmed };
            const evidence = relay?.evidence ?? unconfirmed;
            consumedRelays = appendEvidence(consumedRelays, evidence);
            rememberStepProof();
            proof = appendEvidence(proof, evidence);
            logins = appendLogins(logins, relay?.liveLoginIds);
            pendingRelays.delete(id);
          } else {
            const queued = inbox.get(id)?.at(-1);
            const notice =
              (queued === undefined
                ? undefined
                : spliceSources.get(queued)?.messages.get(id)) ??
              notificationSource(event.data);
            proof = appendEvidence(proof, notice?.evidence);
            logins = appendLogins(logins, notice?.liveLoginIds);
            if (source.kind === 'user-question-reply')
              questionChanged(source.callId, event.seq, undefined, true);
          }
          remember(event.seq, proof, logins);
          break;
        }
        default: {
          const effect =
            sideEffectTypes.has(event.type) && sideEffect.safeParse(event).data;
          if (!effect) {
            remember(event.seq, parentProof, parentLogins);
            break;
          }
          let origin: number | undefined;
          if (effect.type === 'deliverables/presented') {
            origin = calls.get(effect.data.callId)?.seq;
          } else {
            const { jobId, toolCall } = effect.data;
            origin = toolCall && calls.get(toolCall.rootCallId)?.seq;
            if (effect.type === 'job/settled')
              origin = jobRows.get(jobId) ?? origin;
            jobRows.set(jobId, event.seq);
          }
          if (origin === undefined) inheritResult();
          else
            remember(
              event.seq,
              appendEvidence(parentProof, bySequence.get(origin)),
              appendLogins(
                parentLogins,
                liveLoginsBySequence.get(origin)?.logins,
              ),
            );
        }
      }
    },
  };
}

function followPartSchema(z: typeof Zod) {
  const opening = z.object({
    attemptId: z.string(),
    turn: z.int(),
    step: z.int(),
    startedAfterSeq: z.int().min(-1),
  });
  const values = z.looseObject({});
  return z.object({
    type: z.string().optional(),
    key: z.string().optional(),
    changes: z
      .array(z.object({ key: z.string(), val: z.unknown() }))
      .optional(),
    cursor: z.int().min(-1).optional(),
    seq: z.int().optional(),
    asOfSeq: z.int().optional(),
    value: z.unknown().optional(),
    projections: z.object({ asOfSeq: z.int(), values }).optional(),
    values: values.optional(),
    jobs: z
      .array(z.object({ id: z.string(), owner: z.string().optional() }))
      .optional(),
    records: z
      .array(z.object({ event: z.object({ seq: z.int().nonnegative() }) }))
      .optional(),
    event: z.object({ seq: z.int().nonnegative() }).optional(),
    frame: z
      .object({
        attemptId: z.string(),
        type: z.enum(['start', 'chunk', 'end']),
        turn: z.int().optional(),
        step: z.int().optional(),
        startedAfterSeq: z.int().min(-1).optional(),
      })
      .optional(),
    assistantStream: z
      .object({
        activeAttempt: opening.optional(),
      })
      .optional(),
  });
}

export function installModelDisclosureHistory(
  ctx: Context,
  z: typeof Zod,
  native: {
    appendPluginRecord: typeof appendPluginRecord;
    pluginRecordOf: typeof pluginRecordOf;
  },
) {
  const recordedProof = recordedProofSchema(z);
  const legacyFileDispatch = legacyFileDispatchSchema(z);
  const returnFileReceipt = returnFileReceiptSchema(z);
  const reminderDisclosure = reminderDisclosureSchema(z);
  const sideEffect = sideEffectSchema(z);
  const followPart = followPartSchema(z);
  const nativePage = z.object({
    cursor: z.int().min(-1),
    hasMore: z.boolean(),
    records: z.array(z.object({ event: z.unknown() })),
  });
  const object = z.looseObject({});
  const entries = z.array(object);
  type HistoryIndex = ReturnType<typeof historyIndex>;
  type PageIndex = { cursor: number; index: HistoryIndex };
  const indexes = new WeakMap<Session, HistoryIndex>();
  const livePageIndexes = new WeakMap<Session, PageIndex>();
  // Prepared cuts share their immutable event array within one persistence
  // revision. Cache journal evidence only. Publication still checks current grants.
  const preparedIndexes = new WeakMap<
    readonly SessionEvent[],
    { full?: HistoryIndex; page?: PageIndex }
  >();
  ctx.on(
    'session/event',
    (session, event) => indexes.get(original(session))?.accept(event),
    { global: true },
  );
  function buildIndex(
    events: readonly SessionEvent[],
    inheritedEventCount: number,
    origin: string | undefined,
    sessionId: SessionId,
    cursor = events.length - 1,
  ) {
    const index = historyIndex(
      z,
      recordedProof,
      legacyFileDispatch,
      returnFileReceipt,
      reminderDisclosure,
      sideEffect,
      native.pluginRecordOf,
      inheritedEventCount,
      origin === 'subagent' ? inheritedEventCount : undefined,
      sessionId,
    );
    const count = Math.min(events.length, cursor + 1);
    for (let offset = 0; offset < count; offset++)
      index.accept(events[offset]!);
    return index;
  }
  function indexPage(
    previous: PageIndex | undefined,
    cursor: number,
    events: readonly SessionEvent[],
    inheritedEventCount: number,
    origin: string | undefined,
    id: SessionId,
  ): PageIndex {
    // A later journal entry can change evidence for an older event.
    return previous?.cursor === cursor
      ? previous
      : {
          cursor,
          index: buildIndex(events, inheritedEventCount, origin, id, cursor),
        };
  }
  function liveIndex(input: Session) {
    const session = original(input);
    const existing = indexes.get(session);
    if (existing) return existing;
    const index = buildIndex(
      session.snapshotEvents(),
      session.inheritedEventCount,
      session.header.origin,
      session.id,
    );
    indexes.set(session, index);
    return index;
  }
  ctx.on(
    'tools/post-execute',
    async (exec, _result, next) => {
      const decision = await next();
      if (!exec.agent || !decision.additionalContexts?.length) return decision;
      const session = exec.agent.session;
      for (const message of decision.additionalContexts) {
        if (repeatedAccountTool(message) !== exec.name) continue;
        const index = liveIndex(session);
        if (!index.hasProtectedHistory) return decision;
        const anchor = index.reminderCall(exec.callId, exec.rootCallId);
        if (anchor === undefined) continue;
        native.appendPluginRecord(session, reminderDisclosureRecord, {
          messageId: message.id,
          callId: exec.callId,
          rootCallId: exec.rootCallId,
          anchor,
        });
      }
      return decision;
    },
    { global: true, prepend: true },
  );

  return {
    relay(input: Session, outputStart?: number | { assistantSeq: number }) {
      const session = original(input);
      const settlementSequences =
        outputStart === undefined
          ? undefined
          : typeof outputStart === 'number'
            ? settlementOutputSequences(
                session.snapshotEvents(outputStart as SessionLogOffset),
              )
            : [outputStart.assistantSeq];
      return liveIndex(session).relay(settlementSequences);
    },
    record(
      id: SessionId,
      selection: Record<string, unknown>,
      kind: 'assistant' | 'compaction' | 'session-title',
      opening?: { id: string; cursor: number },
      liveLoginIds?: readonly string[],
    ) {
      if (kind === 'session-title') return;
      const sources = Array.isArray(selection.brandMediaHistory)
        ? selection.brandMediaHistory.flatMap(
            (pin) => readBrandMediaHistoryProof(pin) ?? [],
          )
        : [];
      const materials = sources.filter((pin) =>
        isEmployeeMaterialHistoryCandidate([pin]),
      );
      const branded = sources.filter(
        (pin) => !isEmployeeMaterialHistoryCandidate([pin]),
      );
      const brandMedia =
        selection.brandMediaGrant === undefined
          ? undefined
          : {
              rootNativeSessionId: id,
              grant: selection.brandMediaGrant,
              ...(branded.length && { sources: branded }),
            };
      const materialHistory = selection.materialHistory ?? materials;
      const materialInputsChecked = Array.isArray(selection.materialHistory);
      const selected =
        [
          selection.teamHistorySubjects,
          selection.teamHistoryReturns,
          selection.returnFileProofIds,
          selection.mcpHistory,
          materialHistory,
        ].some((ids) => Array.isArray(ids) && ids.length > 0) ||
        Boolean(brandMedia || liveLoginIds?.length) ||
        materialInputsChecked;
      const session = ctx.sessions.get(id);
      if (
        kind === 'assistant' &&
        !selected &&
        (!session ||
          !(
            liveIndex(session).hasProtectedRelayInput ||
            liveIndex(session).hasLegacyMaterialInput ||
            liveIndex(session).hasRetainedSessionReference
          ))
      )
        return;
      if (
        kind === 'compaction' &&
        !selected &&
        (!session || !liveIndex(session).hasProtectedHistory)
      )
        return;
      const anchor = session
        ?.snapshotEvents()
        .findLast(
          ({ type }) =>
            type === (kind === 'assistant' ? 'step/start' : 'compaction/start'),
        );
      if (!session || !anchor || (kind === 'assistant' && !opening))
        throw Error('Missing protected model dispatch origin');
      const {
        teamGrantEpoch,
        teamHistorySubjects,
        teamHistoryReturns,
        returnFileProofIds,
        mcpHistory,
      } = selection;
      const proof = recordedProof.shape.proof.parse({
        ...(brandMedia && { brandMedia }),
        ...(selected && teamGrantEpoch !== undefined && { teamGrantEpoch }),
        ...(teamHistorySubjects !== undefined && { teamHistorySubjects }),
        ...(teamHistoryReturns !== undefined && { teamHistoryReturns }),
        ...(returnFileProofIds !== undefined && { returnFileProofIds }),
        ...(Array.isArray(mcpHistory) && mcpHistory.length && { mcpHistory }),
        ...(Array.isArray(materialHistory) &&
          materialHistory.length && { materialHistory }),
      });
      native.appendPluginRecord(session, modelDisclosureRecord, {
        anchor: anchor.seq,
        kind,
        // Older model stamps could predate relay input checks.
        relayInputsChecked: true,
        ...(liveIndex(session).hasRetainedSessionReference && {
          referenceInputsExcluded: true as const,
        }),
        ...(materialInputsChecked && {
          materialInputsChecked: true as const,
        }),
        ...(opening && {
          attemptId: opening.id,
          startedAfterSeq: opening.cursor,
        }),
        ...(liveLoginIds?.length && { liveLoginIds: [...liveLoginIds] }),
        proof,
      });
    },
    async read(
      id: SessionId,
      raw: unknown,
      signal: AbortSignal,
      cursorState?: DEntryModelFollowCursor,
    ): Promise<DEntryModelDisclosure | undefined> {
      signal.throwIfAborted();
      const frame = followPart.parse(raw);
      // History pages have no frame type. The Host passes the native result
      // before encoding so the event references still identify their source.
      const page =
        frame.type === undefined && frame.records !== undefined
          ? nativePage.parse(raw)
          : undefined;
      if (page?.records.length === 0) return;

      const firstSeq = frame.records?.[0]?.event.seq ?? 0;
      function assertPageSource(
        events: readonly SessionEvent[],
        cursor: number,
        offset: number,
      ) {
        // A native prepared revision owns its immutable events. Matching IDs,
        // cursors or serialized records cannot establish that identity.
        if (
          page &&
          (page.cursor > cursor ||
            page.records.some(({ event }, i) => event !== events[offset + i]))
        )
          throw Error(
            'Native Session history source changed during disclosure',
          );
      }

      const loaded = ctx.sessions.get(id);
      let index: HistoryIndex;
      if (loaded) {
        const session = original(loaded);
        let pageIndex: PageIndex | undefined;
        if (page) {
          const events = await session.readEvents();
          signal.throwIfAborted();
          const current = ctx.sessions.get(id);
          if (!current || original(current) !== session)
            throw Error(
              'Native Session history source changed during disclosure',
            );
          assertPageSource(events, events.length - 1, firstSeq);
          if (page.cursor < session.seq - 1) {
            pageIndex = indexPage(
              livePageIndexes.get(session),
              page.cursor,
              events,
              session.inheritedEventCount,
              session.header.origin,
              id,
            );
            livePageIndexes.set(session, pageIndex);
          }
        }
        index = pageIndex?.index ?? liveIndex(session);
      } else {
        const snapshot = await inspectNativeSession(ctx, id, signal);
        assertPageSource(snapshot.events, snapshot.cursor, firstSeq);
        const prepared = snapshot.source === 'prepared';
        const cut =
          page && page.cursor < snapshot.cursor ? page.cursor : undefined;
        const retained = prepared
          ? (preparedIndexes.get(snapshot.events) ?? {})
          : undefined;
        const { events, inheritedEventCount, meta } = snapshot;
        if (cut === undefined) {
          index =
            retained?.full ??
            buildIndex(events, inheritedEventCount, meta.origin, id);
          if (retained) retained.full = index;
        } else {
          const pageIndex = indexPage(
            retained?.page,
            cut,
            events,
            inheritedEventCount,
            meta.origin,
            id,
          );
          index = pageIndex.index;
          if (retained) retained.page = pageIndex;
        }
        if (retained) preparedIndexes.set(events, retained);
      }
      signal.throwIfAborted();
      const proofs: DEntryModelDisclosureProof[] = [];
      const positions = new Map<string, number>();
      const byProof = new WeakMap<
        Proof,
        Map<readonly string[] | undefined, number>
      >();
      const join = readEvidence();
      function position(
        evidence: Evidence | undefined,
        liveLoginIds?: readonly string[],
      ) {
        if (!hasEvidence(evidence) && !liveLoginIds?.length) return;
        const proof = join(evidence);
        const logins =
          !proof.unconfirmed && liveLoginIds?.length ? liveLoginIds : undefined;
        let byLogins = byProof.get(proof);
        if (!byLogins) {
          byLogins = new Map();
          byProof.set(proof, byLogins);
        }
        const cached = byLogins.get(logins);
        if (cached !== undefined) return cached;
        const joined = withLiveLogins(proof, logins);
        const key = JSON.stringify(joined);
        let position = positions.get(key);
        if (position === undefined) {
          position = proofs.push(joined) - 1;
          positions.set(key, position);
        }
        byLogins.set(logins, position);
        return position;
      }
      const activeAttempt = frame.assistantStream?.activeAttempt;
      const live = frame.frame;
      if (cursorState && frame.type === 'snapshot')
        cursorState.attempt = activeAttempt;
      if (
        cursorState &&
        live?.type === 'start' &&
        live.turn !== undefined &&
        live.step !== undefined &&
        live.startedAfterSeq !== undefined
      ) {
        cursorState.attempt = {
          attemptId: live.attemptId,
          turn: live.turn,
          step: live.step,
          startedAfterSeq: live.startedAfterSeq,
        };
      }
      const bound = cursorState?.attempt;
      const attempt =
        bound && live?.attemptId === bound.attemptId
          ? index.attempt(bound)
          : undefined;
      // A newly appended journal item is live even on a subscription without
      // assistant-stream start/chunk/end. Historical records below use only
      // the source proof and the browser's current login.
      const whole = frame.event
        ? position(
            index.publicationEvidence(frame.event.seq),
            cursorState && index.liveLogins(frame.event.seq),
          )
        : position(attempt?.evidence, attempt?.liveLoginIds);
      if (
        cursorState &&
        live?.type === 'end' &&
        bound?.attemptId === live.attemptId
      )
        delete cursorState.attempt;
      const activeEvidence = activeAttempt && index.attempt(activeAttempt);
      const stream = position(
        activeEvidence?.evidence,
        activeEvidence?.liveLoginIds,
      );
      const projectionCut =
        frame.projections ??
        (frame.values
          ? { asOfSeq: frame.asOfSeq, values: frame.values }
          : undefined);
      const projections: NonNullable<DEntryModelDisclosure['projections']> = [];
      function project(
        key: DEntryModelProjectionKey,
        value: unknown,
        cut: number | undefined,
        liveThrough: number | undefined,
        delta = false,
      ) {
        if (value == null) return;
        function add(
          path: DEntryModelProjectionPath,
          item: Record<string, unknown>,
          occurrence = 0,
        ) {
          const { evidence, liveLoginIds } = index.projection(
            key,
            item,
            cut,
            liveThrough,
            delta,
            path,
            occurrence,
          );
          const proof = position(evidence, liveLoginIds);
          if (proof !== undefined) projections.push([path, proof]);
        }
        switch (key) {
          case 'title':
          case 'todos':
            add([key], {});
            break;
          case 'subagent':
            add([key], object.parse(value));
            break;
          case 'turnOutline':
            entries.parse(value).forEach((item, offset) => {
              for (const part of ['prompt', 'response'] as const)
                if (item[part] !== '') add([key, part, offset], item);
            });
            break;
          case 'subagentCatalog':
            entries
              .parse(value)
              .forEach((item, offset) => add([key, offset], item));
            break;
          case 'userQuestions': {
            const rows = object.parse(value);
            for (const bucket of ['active', 'settled'] as const) {
              const occurrences = new Map<unknown, number>();
              entries.parse(rows[bucket]).forEach((item, offset) => {
                const occurrence = occurrences.get(item.callId) ?? 0;
                occurrences.set(item.callId, occurrence + 1);
                add([key, bucket, offset], item, occurrence);
              });
            }
            break;
          }
          case 'inbox': {
            const rows = object.parse(value);
            for (const bucket of ['next-turn', 'next-step'] as const)
              entries
                .parse(rows[bucket])
                .forEach((item, offset) => add([key, bucket, offset], item));
            break;
          }
        }
      }
      const snapshotCut =
        frame.records !== undefined ? frame.cursor : undefined;
      if (frame.type === 'projection') {
        for (const { key, val } of frame.changes ?? [
          { key: frame.key, val: frame.value },
        ])
          if (isDEntryModelProjectionKey(key))
            project(key, val, frame.seq, frame.seq, true);
      } else if (projectionCut)
        for (const key of dEntryModelProjectionKeys)
          project(
            key,
            projectionCut.values[key],
            projectionCut.asOfSeq,
            frame.type === 'snapshot' ? frame.cursor : projectionCut.asOfSeq,
          );
      if (frame.type === 'rows') {
        for (const job of frame.jobs ?? []) {
          if (job.owner !== id) continue;
          const origin = index.job(job.id);
          const proof = position(origin.evidence, origin.liveLoginIds);
          if (proof !== undefined) projections.push([['jobs', job.id], proof]);
        }
      }
      const records = frame.records?.flatMap(({ event }) => {
        const source = position(
          index.publicationEvidence(event.seq),
          index.liveLoginsAt(event.seq, snapshotCut),
        );
        return source === undefined
          ? []
          : [[event.seq, source] as [number, number]];
      });
      if (!proofs.length) return;
      return {
        sourceNativeSessionId: id,
        proofs,
        frame: whole,
        assistantStream: stream,
        ...(projections.length && { projections }),
        records,
      };
    },
  };
}
