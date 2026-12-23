import { isNativeScheduleChangeNotice } from '../native-inbox-facts.mjs';
import {
  accountDisclosurePolicy,
  accountHistoryRecord,
  isNativeCompactionRecord,
  repeatedAccountTool,
} from './turn-facts.js';
import {
  emptyMemoryDigest,
  readPersonalMemoryDigest,
  usesPersonalMemory,
} from './memory-frames.js';
export {
  accountDisclosurePolicy,
  accountHistoryRecord,
  admittedAccountSteerTarget,
  isNativeCompactionRecord,
  repeatedAccountTool,
} from './turn-facts.js';
import type {
  BrandMediaHistoryProof,
  brandMediaHistoryLimit as ContractBrandMediaHistoryLimit,
} from '@allrice/contracts';
import type {} from '@deepseek-ai/dsh-compaction/types';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {
  GenerateOptions,
  ToolCallId,
  UserMessage,
} from '@deepseek-ai/dsh-llm';
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session';
import type {
  PluginRecord,
  SessionEvent,
} from '@deepseek-ai/dsh-session/types';

export type AccountToolDisclosure = Readonly<{
  boundaries: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  projectedReplies: ReadonlySet<string>;
  authorized: ReadonlySet<string>;
  brandSources: ReadonlyMap<string, BrandMediaHistoryProof[]>;
  brandFrames: ReadonlyMap<string, BrandMediaFrame>;
}>;

export type BrandMediaFrame = {
  branded: boolean;
  history: BrandMediaHistoryProof[];
  sameGrant: boolean;
  replayed: boolean;
  memoryDigest?: string;
  scheduled?: true;
  checkpoint?: true;
  confirmedBrand?: true;
  unproven?: true;
};
export type DisclosureKind =
  'human-tools' | 'brand-media' | 'goal' | 'personal-memory';
export const skillHistoryRecord = 'plugin:allrice/skill-history';
export type AccountToolDenial = {
  version: 1;
  phase: 'tool-denial';
  assistantSeq: SessionSeq;
  callSeq: SessionSeq;
  feedback?: string;
};
export const brandMediaCompactionPolicy = 1;
export const projectedBrandRequests = new WeakSet<GenerateOptions>();
export function requiresHumanAccountInput(name: string) {
  return (
    name === 'mcp__allrice__memory_read' ||
    name === 'mcp__allrice__memory_remember' ||
    name === 'materials_project_query' ||
    name.startsWith('mcp__allrice__vocational_')
  );
}

type DeniedHistory = {
  calls: Map<string, Set<ToolCallId>>;
  withheld: Set<string>;
  confirmed: Map<string, Set<ToolCallId>>;
  feedback: Map<string, string[]>;
};
const cordisOriginal = Symbol.for('cordis.original');
const denialSnapshots = new WeakMap<
  Session | readonly SessionEvent[],
  { seq: number; legacyDenial: string; history: DeniedHistory }
>();

function readDeniedHistory(
  events: readonly SessionEvent[],
  legacyDenial: string,
  session?: Session,
): DeniedHistory {
  // Live snapshots are fresh arrays. The Session instance separates
  // generations that reuse the same id and cursor.
  const key = !Object.isFrozen(events)
    ? undefined
    : session
      ? ((Reflect.get(session, cordisOriginal) as Session | undefined) ??
        session)
      : events;
  const seq = session?.seq ?? events.length;
  const cached = key && denialSnapshots.get(key);
  if (cached?.seq === seq && cached.legacyDenial === legacyDenial)
    return cached.history;
  const history: DeniedHistory = {
    calls: new Map(),
    withheld: new Set(),
    confirmed: new Map(),
    feedback: new Map(),
  };
  const deniedSequences = new Set<number>();
  let deniedNames = new Set<string>();
  let currentAssistant:
    Extract<SessionEvent, { type: 'assistant/message' }> | undefined;
  function deny(assistantId: string, callId: ToolCallId, name: string) {
    const calls = history.calls.get(assistantId) ?? new Set<ToolCallId>();
    calls.add(callId);
    history.calls.set(assistantId, calls);
    deniedNames.add(name);
  }
  for (const event of events as readonly (SessionEvent | PluginRecord)[]) {
    switch (event.type) {
      case 'turn/start':
        deniedNames = new Set();
        currentAssistant = undefined;
        break;
      case 'assistant/message':
        currentAssistant = event;
        break;
      case skillHistoryRecord: {
        if (
          !('ignorable' in event) ||
          event.ignorable !== true ||
          !event.data ||
          typeof event.data !== 'object' ||
          !('version' in event.data) ||
          event.data.version !== 1 ||
          !('phase' in event.data) ||
          event.data.phase !== 'tool-denial' ||
          !('assistantSeq' in event.data) ||
          !('callSeq' in event.data) ||
          typeof event.data.assistantSeq !== 'number' ||
          typeof event.data.callSeq !== 'number'
        )
          break;
        const { assistantSeq, callSeq } = event.data;
        const assistant = events[assistantSeq];
        const call = events[callSeq];
        if (
          assistant?.type !== 'assistant/message' ||
          call?.type !== 'tool/call' ||
          assistant.seq !== assistantSeq ||
          call.seq !== callSeq ||
          assistantSeq >= callSeq ||
          callSeq >= event.seq ||
          assistant.data.turn !== call.data.turn ||
          assistant.data.step !== call.data.step ||
          !assistant.data.message.content.some(
            (block) =>
              block.type === 'tool-call' &&
              block.id === call.data.callId &&
              block.name === call.data.name,
          )
        )
          break;
        const assistantId = assistant.data.message.id;
        deny(assistantId, call.data.callId, call.data.name);
        const confirmed =
          history.confirmed.get(assistantId) ?? new Set<ToolCallId>();
        confirmed.add(call.data.callId);
        history.confirmed.set(assistantId, confirmed);
        const feedback = 'feedback' in event.data && event.data.feedback;
        if (
          typeof feedback === 'string' &&
          feedback &&
          feedback.length <= 2_048
        ) {
          const previous = history.feedback.get(assistantId) ?? [];
          previous.push(feedback);
          history.feedback.set(assistantId, previous);
        }
        deniedSequences.add(callSeq);
        break;
      }
      case 'tool/result': {
        const { message, turn, step } = event.data;
        const first = message.content[0];
        if (
          currentAssistant?.data.turn === turn &&
          currentAssistant.data.step === step &&
          message.isError &&
          message.content.length === 1 &&
          first?.type === 'text' &&
          first.text === legacyDenial
        ) {
          // Older journals lack the guard record. The exact native refusal
          // and its owning assistant can only withhold history, never prove
          // zero side effects or generate a correction for a later turn.
          const matching = currentAssistant.data.message.content.filter(
            (block) =>
              block.type === 'tool-call' && block.id === message.toolCallId,
          );
          const call = matching.length === 1 ? matching[0] : undefined;
          const sourceSeq = event.sourceEventSeqs?.[0];
          const source =
            sourceSeq === undefined ? undefined : events[sourceSeq];
          if (
            call?.type === 'tool-call' &&
            requiresHumanAccountInput(call.name) &&
            (sourceSeq === undefined ||
              (source?.type === 'tool/call' &&
                source.data.turn === turn &&
                source.data.step === step &&
                source.data.callId === call.id &&
                source.data.name === call.name))
          ) {
            deny(currentAssistant.data.message.id, call.id, call.name);
            deniedSequences.add(event.seq);
          }
        }
        if (
          deniedSequences.has(event.seq) ||
          event.sourceEventSeqs?.some((seq) => deniedSequences.has(seq))
        ) {
          history.withheld.add(event.data.message.id);
          deniedSequences.add(event.seq);
        }
        break;
      }
      case 'user/message':
        if (deniedNames.has(repeatedAccountTool(event.data) ?? ''))
          history.withheld.add(event.data.id);
        break;
    }
  }
  if (key) denialSnapshots.set(key, { seq, legacyDenial, history });
  return history;
}

/** Scope a refusal to the original native occurrence, even if a later
 * request grants access to the same tool or a different Skill revision. */
export function redactAccountToolDenials(
  request: GenerateOptions,
  events: readonly SessionEvent[],
  legacyDenial: string,
  returnFeedback?: {
    replies: ReadonlySet<string>;
    accept(text: readonly string[]): void;
  },
  session?: Session,
): GenerateOptions {
  const { calls, withheld, feedback } = readDeniedHistory(
    events,
    legacyDenial,
    session,
  );
  const latest = request.messages.findLast(
    (message) => message.role === 'assistant',
  );
  if (latest?.id && returnFeedback?.replies.has(latest.id)) {
    const correction = feedback.get(latest.id);
    if (correction?.length) returnFeedback.accept([...new Set(correction)]);
  }
  if (!calls.size && !withheld.size) return request;
  return {
    ...request,
    messages: request.messages.flatMap(
      (message): GenerateOptions['messages'] => {
        if (message.id && withheld.has(message.id)) return [];
        if (message.role !== 'assistant') return [message];
        const denied = calls.get(message.id);
        if (!denied) return [message];
        const content = message.content.filter(
          (block) => block.type === 'tool-call' && !denied.has(block.id),
        );
        const { provider, model } = message.source;
        return content.length
          ? [
              {
                ...message,
                content,
                source: { kind: 'model' as const, provider, model },
              },
            ]
          : [];
      },
    ),
  };
}
type BrandMediaHistoryIdentity = {
  sessionId: string;
  grant: string | null;
};
type BrandMediaHistoryGrant = BrandMediaHistoryIdentity & {
  version: 1;
  human: boolean;
  replayed: boolean;
  history: BrandMediaHistoryProof[];
};
export const brandMediaHistoryGrants = new WeakMap<
  GenerateOptions,
  BrandMediaHistoryGrant
>();

export function isNativeTurnAdvisory(message: Pick<UserMessage, 'source'>) {
  const source = message.source as {
    kind: string;
    form?: string;
    summary?: string;
    entries?: readonly { name: string; description: string }[];
  };
  return (
    source.kind === 'runtime-context' ||
    source.kind === 'time-context' ||
    (source.kind === 'model-selection' &&
      source.form === 'notice' &&
      typeof source.summary === 'string') ||
    (source.kind === 'skill-catalog' &&
      source.form === 'catalog' &&
      Array.isArray(source.entries) &&
      source.entries.every(
        (entry) =>
          typeof entry?.name === 'string' &&
          typeof entry.description === 'string',
      )) ||
    (source.kind === 'repeat-tool-reminder' &&
      source.form === 'notice' &&
      typeof source.summary === 'string')
  );
}

/** The visible request can start at a compacted checkpoint. Attribute the
 * remaining reply and notice IDs against the original native journal. */
export type AccountHistorySourcePolicy = {
  continuation?: boolean;
};

export function readAccountToolDisclosure(
  events: readonly SessionEvent[],
  restricts: (name: string, args: string, assistantId: string) => boolean,
  kind: DisclosureKind = 'brand-media',
  brandMedia?: BrandMediaHistoryIdentity & {
    readTool: string;
    dataTools: readonly string[];
    restoreHistory?: boolean;
    withholdUnknownBrandProof?: boolean;
    protectedInput?(message: UserMessage): boolean;
    provedResourceResult?(sequence: number): boolean;
  },
  teamReturnDenial?: string,
  session?: Session,
  policy?: AccountHistorySourcePolicy,
): AccountToolDisclosure {
  const userInput = readHistoryUserInputs(events);
  const continuation = policy?.continuation === true;
  const deniedCalls =
    teamReturnDenial === undefined
      ? undefined
      : readDeniedHistory(events, teamReturnDenial, session).confirmed;
  const boundaries = new Set<string>();
  const hidden = new Set<string>();
  const projectedReplies = new Set<string>();
  const authorized = new Set<string>();
  const brandSources = new Map<string, BrandMediaHistoryProof[]>();
  const brandFrames = new Map<string, BrandMediaFrame>();
  const restrictedSequences = new Set<number>();
  // Retain the provenance of stripped calls and their derivatives until
  // a verified replacement removes those exact events from model history.
  const continuationRestricted = new Set<number>();
  const continuationCalls = new Set<string>();
  const fileHistorySequences = new Set<number>();
  const memorySequences = new Set<number>();
  const calls = new Map<string, boolean>();
  const toolResults = new Map<
    number,
    {
      turn: number;
      restricted: boolean;
      brandDataTool?: string;
      independentData?: boolean;
      memory?: boolean;
      fileHistory?: boolean;
    }
  >();
  const repeated = new Map<string, boolean>();
  const brandDataCalls = new Map<string, string>();
  const independentCalls = new Set<string>();
  type CompactionProjection = {
    anchor: number;
    compactionId: string;
    projected: boolean;
    memoryProjected: boolean;
    brandFrame?: BrandMediaFrame;
  };
  const compactionSummaries = new Map<
    number,
    CompactionProjection & {
      shadowed: readonly number[];
      start: number;
      end: number;
    }
  >();
  let compacting: CompactionProjection | undefined;
  let step:
    | {
        anchor: number;
        turn: number;
        index: number;
        projected: boolean;
        humanToolsProjected: boolean;
        authorized: boolean;
        memoryDigest?: string;
        brandFrame?: BrandMediaFrame;
        materialInputsChecked?: true;
      }
    | undefined;
  let afterRestrictedCall: boolean = false;
  let afterMemoryFrame = false;
  let afterFileHistory = false;
  const turnSources = new Map<string, BrandMediaHistoryProof>();
  let unprovenBrandData = false;
  let hasUnprovenFileInput = false;
  let scheduledInput = false;
  let hasIndependentData = false;
  let hasUnprovedIndependentData = false;
  let hasCurrentIndependentData = false;
  let currentTurn: number | undefined;
  let firstInput = true;
  let humanContext = false;
  const hide = (id: string, sequence: number) => {
    hidden.add(id);
    restrictedSequences.add(sequence);
  };

  for (const event of events) {
    const pluginEvent = event as {
      type: string;
      ignorable?: true;
      data: unknown;
    };
    if (
      pluginEvent.type === accountHistoryRecord &&
      pluginEvent.ignorable &&
      pluginEvent.data &&
      typeof pluginEvent.data === 'object'
    ) {
      const {
        phase,
        anchor,
        protectedKinds,
        disclosurePolicy,
        brandMediaGrant,
        brandMediaCompaction,
        currentMaterialHistory,
      } = pluginEvent.data as Record<string, unknown>;
      const projectionKinds =
        disclosurePolicy === accountDisclosurePolicy &&
        Array.isArray(protectedKinds)
          ? protectedKinds
          : [];
      const projected = projectionKinds.includes(kind);
      const humanToolsProjected = projectionKinds.includes('human-tools');
      if (
        phase === 'compaction' &&
        compacting &&
        anchor === compacting.anchor
      ) {
        compacting.projected =
          projected &&
          (kind !== 'brand-media' ||
            brandMediaCompaction === brandMediaCompactionPolicy);
        compacting.memoryProjected =
          kind === 'brand-media' && projectionKinds.includes('personal-memory');
        if (
          kind === 'brand-media' &&
          disclosurePolicy === accountDisclosurePolicy
        ) {
          const frame = readBrandFrame(brandMediaGrant, brandMedia);
          if (frame?.confirmedBrand) {
            compacting.projected = false;
            compacting.brandFrame = { ...frame, checkpoint: true };
          }
        }
      }
      if (phase === 'assistant' && step && anchor === step.anchor) {
        delete step.materialInputsChecked;
        step.projected = projected;
        step.humanToolsProjected = humanToolsProjected;
        const memoryDigest = readPersonalMemoryDigest(
          pluginEvent.data as Record<string, unknown>,
        );
        if (memoryDigest) {
          step.memoryDigest = memoryDigest;
          if (kind === 'brand-media')
            step.brandFrame = {
              branded: false,
              history: [],
              sameGrant: false,
              replayed: false,
              memoryDigest,
            };
        }
        if (
          kind === 'brand-media' &&
          brandMedia?.withholdUnknownBrandProof &&
          hasHistoricalBrandProof(brandMediaGrant)
        ) {
          step.brandFrame = {
            branded: true,
            sameGrant: false,
            history: [],
            replayed: false,
            unproven: true,
            memoryDigest,
          };
        } else if (
          kind === 'brand-media' &&
          disclosurePolicy === accountDisclosurePolicy
        ) {
          const frame = readBrandFrame(
            brandMediaGrant,
            brandMedia,
            memoryDigest,
          );
          if (frame) {
            step.authorized =
              frame.sameGrant &&
              brandMedia?.restoreHistory !== false &&
              memoryDigest !== undefined;
            step.brandFrame = frame;
          }
        }
        if (
          kind === 'brand-media' &&
          disclosurePolicy === accountDisclosurePolicy &&
          currentMaterialHistory &&
          typeof currentMaterialHistory === 'object' &&
          'sessionId' in currentMaterialHistory &&
          currentMaterialHistory.sessionId === brandMedia?.sessionId &&
          'history' in currentMaterialHistory &&
          Array.isArray(currentMaterialHistory.history) &&
          currentMaterialHistory.history.length <= brandMediaHistoryLimit &&
          !step.brandFrame?.branded
        ) {
          const pins = currentMaterialHistory.history.flatMap(
            (pin: unknown) => readBrandMediaHistoryProof(pin) ?? [],
          );
          if (
            pins.length === currentMaterialHistory.history.length &&
            (!pins.length || isEmployeeMaterialHistoryCandidate(pins))
          ) {
            step.materialInputsChecked = true;
            step.brandFrame = {
              branded: false,
              history: [...(step.brandFrame?.history ?? []), ...pins],
              sameGrant: false,
              replayed: step.brandFrame?.replayed ?? false,
              memoryDigest,
            };
          }
        }
      }
    }
    switch (event.type) {
      case 'turn/start':
        currentTurn = event.data.turn;
        firstInput = true;
        humanContext = false;
        afterRestrictedCall = false;
        afterMemoryFrame = false;
        afterFileHistory = false;
        turnSources.clear();
        unprovenBrandData = false;
        hasUnprovenFileInput = false;
        scheduledInput = false;
        hasCurrentIndependentData = false;
        step = undefined;
        calls.clear();
        continuationCalls.clear();
        brandDataCalls.clear();
        independentCalls.clear();
        break;
      case 'step/start':
        step = {
          anchor: event.seq,
          turn: event.data.turn,
          index: event.data.step,
          projected: false,
          humanToolsProjected: false,
          authorized: false,
        };
        break;
      case 'step/end':
      case 'turn/end':
        step = undefined;
        break;
      case 'assistant/attempt':
        if (step) {
          step.projected = false;
          step.humanToolsProjected = false;
          step.authorized = false;
          step.memoryDigest = undefined;
          step.brandFrame = undefined;
          delete step.materialInputsChecked;
        }
        break;
      case 'compaction/start':
        compacting = {
          anchor: event.seq,
          compactionId: event.data.compactionId,
          projected: false,
          memoryProjected: false,
        };
        break;
      case 'compaction/summary':
        if (
          compacting &&
          event.data.compactionId === compacting.compactionId &&
          event.data.llmStreamCall === true
        )
          compactionSummaries.set(event.seq, {
            ...compacting,
            shadowed: event.data.shadowedSeqs,
            ...event.data.shadowedRange,
          });
        break;
      case 'compaction/end':
        compacting = undefined;
        break;
      case 'agent/inbox/spliced':
        if (afterRestrictedCall) {
          for (const { id, source } of event.data.inserted) {
            const inputKind: string = source.kind;
            if (inputKind === 'tool-goal') hidden.add(id);
          }
        }
        break;
      case 'user/message': {
        const { id, source } = event.data;
        const {
          kind: inputKind,
          scheduleChange,
          files,
        } = userInput(event.data);
        if (scheduleChange) break;
        if (brandMedia?.protectedInput?.(event.data)) {
          unprovenBrandData = true;
          afterRestrictedCall = true;
          hide(id, event.seq);
        }
        // File bytes can enter at model dispatch through a human input or
        // a native reminder, without a corresponding tool result.
        if (
          (kind === 'brand-media' || kind === 'goal') &&
          (!hasUnprovenFileInput || kind === 'goal') &&
          (inputKind === 'user' || inputKind === 'schedule')
        ) {
          const inputs = files(kind === 'brand-media');
          if (inputs) {
            if (!hasUnprovenFileInput) {
              for (const pin of inputs)
                turnSources.set(brandMediaHistoryKey(pin), pin);
            }
            if (kind === 'goal' && inputs.length > 0)
              restrictedSequences.add(event.seq);
            if (kind === 'brand-media' && inputs.length > 0)
              fileHistorySequences.add(event.seq);
          } else {
            hasUnprovenFileInput = true;
            if (kind === 'goal') restrictedSequences.add(event.seq);
          }
        } else if (
          kind === 'goal' &&
          source.kind !== 'compact-checkpoint' &&
          event.data.content.some((block) => block.type !== 'text')
        ) {
          hasUnprovenFileInput = true;
          restrictedSequences.add(event.seq);
        }
        if (inputKind === 'schedule' || inputKind === 'goal') {
          humanContext = false;
          if (inputKind === 'schedule') scheduledInput = true;
          if (firstInput) boundaries.add(id);
          firstInput = false;
        } else if (inputKind === 'user' || inputKind === 'retry') {
          if (firstInput) humanContext = true;
          firstInput = false;
        } else if (
          inputKind === 'agent-message' ||
          inputKind === 'subagent-settled'
        ) {
          humanContext = false;
          firstInput = false;
        } else if (source.kind === 'compact-checkpoint') {
          // rc.2 cites the compaction, the summary and the replaced nodes.
          // Older checkpoints without the replaced nodes cannot prove scope.
          const sources = event.sourceEventSeqs;
          const summary =
            sources?.[1] === undefined
              ? undefined
              : compactionSummaries.get(sources[1]);
          const projection =
            summary?.anchor === sources?.[0] &&
            summary?.compactionId === source.compactionId
              ? summary
              : undefined;
          if (isNativeCompactionRecord(event) && projection?.brandFrame) {
            const frame = projection.brandFrame;
            brandFrames.set(id, frame);
            if (
              frame.sameGrant &&
              brandMedia?.restoreHistory !== false &&
              !brandMedia?.withholdUnknownBrandProof
            ) {
              authorized.add(id);
              brandSources.set(id, frame.history);
            } else hide(id, event.seq);
          } else if (
            !isNativeCompactionRecord(event) ||
            !sources ||
            (!projection?.projected &&
              sources.some(
                (seq) =>
                  restrictedSequences.has(seq) ||
                  fileHistorySequences.has(seq) ||
                  (memorySequences.has(seq) && !projection?.memoryProjected),
              ))
          )
            hide(id, event.seq);
          if (
            continuation &&
            projection &&
            sources &&
            isNativeCompactionRecord(event) &&
            typeof event.surfaceOp === 'object' &&
            event.surfaceOp.op === 'replace' &&
            projection.start === event.surfaceOp.startSeq &&
            projection.end === event.surfaceOp.endSeq &&
            projection.shadowed[0] === projection.start &&
            projection.shadowed.at(-1) === projection.end &&
            projection.shadowed.length === sources.length - 2 &&
            projection.shadowed.every(
              (seq, index) => seq === sources[index + 2],
            )
          ) {
            // The replacement range follows visible surface order. A prior
            // replacement can put a higher native sequence before a lower one.
            let replacedRestricted = false;
            for (const sequence of projection.shadowed) {
              if (continuationRestricted.delete(sequence))
                replacedRestricted = true;
            }
            if (replacedRestricted && !projection.projected)
              continuationRestricted.add(event.seq);
            if (projection.projected && !continuationRestricted.size) {
              boundaries.add(id);
              afterRestrictedCall = false;
            }
          }
        } else if (inputKind === 'tool-goal') {
          if (afterRestrictedCall || hidden.has(id)) hide(id, event.seq);
        } else {
          const repeatedTool = repeatedAccountTool(event.data);
          if (repeatedTool) {
            if (afterMemoryFrame) memorySequences.add(event.seq);
            if (afterRestrictedCall || repeated.get(repeatedTool))
              hide(id, event.seq);
          }
        }
        break;
      }
      case 'assistant/message': {
        const { id, content } = event.data.message;
        const currentStep =
          step &&
          step.turn === event.data.turn &&
          step.index === event.data.step
            ? step
            : undefined;
        const projected = currentStep?.projected === true;
        const authorizedReply = currentStep?.authorized === true;
        const memoryDigest = currentStep?.memoryDigest;
        const unprovenSource = unprovenBrandData || hasUnprovenFileInput;
        const frame =
          currentStep?.brandFrame ??
          (kind === 'brand-media' && (turnSources.size || unprovenSource)
            ? {
                branded: false,
                history: [],
                sameGrant: false,
                replayed: false,
                unproven: true as const,
              }
            : undefined);
        let frameHistory: BrandMediaHistoryProof[] | undefined;
        const usesMemory =
          memoryDigest !== undefined && memoryDigest !== emptyMemoryDigest;
        // human-tools projected turns (schedule, mixed, brandMediaAi) never
        // receive Host personal memory (memory-context.ts:406-410); brandMediaAi
        // and pre-digest historical records may omit the memory digest header.
        // Treat them as cleanMemory for Goal replay while leaving projected = false
        // so file/non-text/restricted input checks still strictly isolate tainted reminders.
        const cleanMemory =
          memoryDigest === emptyMemoryDigest ||
          (kind === 'goal' &&
            memoryDigest === undefined &&
            currentStep?.humanToolsProjected === true);
        afterMemoryFrame =
          kind === 'brand-media'
            ? frame?.memoryDigest === undefined ||
              usesPersonalMemory(frame.memoryDigest)
            : kind === 'goal'
              ? usesMemory || (!projected && !cleanMemory)
              : false;
        if (afterMemoryFrame) memorySequences.add(event.seq);
        if (frame) {
          const sources = new Map<string, BrandMediaHistoryProof>();
          for (const [key, pin] of turnSources) {
            // Only discard raw locators that the Host classified and checked.
            const keyForFile =
              pin.kind === 'quote'
                ? derivedFileLocator(pin.encoded)
                : undefined;
            if (
              !currentStep?.materialInputsChecked ||
              (!isMaterialLocator(pin) && !keyForFile)
            )
              sources.set(key, pin);
          }
          for (const pin of frame.history)
            sources.set(brandMediaHistoryKey(pin), pin);
          frameHistory = [...sources.values()];
          // The Skill journal independently authorizes earlier resource reads
          // and their descendants. Other vocational data still taints replay.
          brandFrames.set(id, {
            ...frame,
            history: frameHistory,
            ...(scheduledInput && { scheduled: true as const }),
            ...((unprovenSource ||
              (!frame.branded &&
                frameHistory.length > 0 &&
                hasIndependentData &&
                (hasUnprovedIndependentData ||
                  hasCurrentIndependentData ||
                  !confirmedFilesOnly(frameHistory)))) && {
              unproven: true as const,
            }),
          });
        }
        afterFileHistory =
          kind === 'brand-media' &&
          Boolean(frameHistory?.length || unprovenSource);
        if (afterFileHistory) fileHistorySequences.add(event.seq);
        if (currentStep) {
          currentStep.memoryDigest = undefined;
          currentStep.brandFrame = undefined;
          delete currentStep.materialInputsChecked;
          currentStep.authorized = false;
          currentStep.projected = false;
          currentStep.humanToolsProjected = false;
        }
        if (projected) {
          projectedReplies.add(id);
        }
        // Older model calls can have received Host memory without a native
        // tool call. Goal rounds retain ordinary replies only when they prove
        // empty Host memory and zero prior restricted, file/non-text, or
        // memory-tainted inputs. A return can retain independent replies
        // and pairs scoped to this return, while cropping derivatives of
        // any old or newly withheld privileged calls.
        const derived: boolean =
          kind === 'brand-media'
            ? !projected && restrictedSequences.size > 0
            : kind === 'goal'
              ? (!projected &&
                  (!cleanMemory ||
                    restrictedSequences.size > 0 ||
                    memorySequences.size > 0 ||
                    hasUnprovenFileInput ||
                    turnSources.size > 0)) ||
                usesMemory
              : !projected &&
                (afterRestrictedCall ||
                  Boolean(continuation && continuationRestricted.size) ||
                  (teamReturnDenial === undefined &&
                    !(continuation && humanContext)));
        const inheritsRestrictedSource = Boolean(
          continuation && !projected && continuationRestricted.size,
        );
        if (inheritsRestrictedSource) continuationRestricted.add(event.seq);
        if (derived) hide(id, event.seq);
        calls.clear();
        continuationCalls.clear();
        brandDataCalls.clear();
        independentCalls.clear();
        const withheldBrandFrame = Boolean(
          brandMedia?.withholdUnknownBrandProof && frame?.branded,
        );
        let restricted = false;
        for (const block of content) {
          if (block.type !== 'tool-call' || deniedCalls?.get(id)?.has(block.id))
            continue;
          const restrictedTool = restricts(block.name, block.arguments, id);
          if (continuation && (restrictedTool || inheritsRestrictedSource)) {
            continuationCalls.add(block.id);
            continuationRestricted.add(event.seq);
          }
          const privateCall: boolean =
            derived || withheldBrandFrame || restrictedTool;
          restricted ||= privateCall;
          calls.set(block.id, Boolean(calls.get(block.id) || privateCall));
          repeated.set(block.name, privateCall);
          if (brandMedia?.dataTools.includes(block.name))
            brandDataCalls.set(block.id, block.name);
          if (brandMedia && requiresHumanAccountInput(block.name))
            independentCalls.add(block.id);
        }
        afterRestrictedCall =
          derived || withheldBrandFrame || (restricted && !projected);
        if (derived || restricted || withheldBrandFrame) {
          restrictedSequences.add(event.seq);
          if (
            authorizedReply &&
            frameHistory &&
            !hasUnprovenFileInput &&
            !hasIndependentData &&
            !unprovenBrandData &&
            !event.data.interrupted
          ) {
            authorized.add(id);
            brandSources.set(id, frameHistory);
          }
        }
        break;
      }
      case 'tool/result': {
        const { id, toolCallId, isError, content } = event.data.message;
        const source = event.sourceEventSeqs?.[0];
        const previous =
          source !== undefined &&
          typeof event.surfaceOp === 'object' &&
          event.surfaceOp.op === 'replace' &&
          event.surfaceOp.startSeq === source &&
          event.surfaceOp.endSeq === source
            ? toolResults.get(source)
            : undefined;
        const {
          turn,
          restricted,
          brandDataTool,
          independentData,
          memory,
          fileHistory,
        } = previous ?? {
          turn: event.data.turn,
          restricted: calls.get(toolCallId) ?? afterRestrictedCall,
          brandDataTool: brandDataCalls.get(toolCallId),
          independentData: independentCalls.has(toolCallId),
          memory: afterMemoryFrame,
          fileHistory: afterFileHistory,
        };
        toolResults.set(event.seq, {
          turn,
          restricted,
          brandDataTool,
          independentData,
          memory,
          fileHistory,
        });
        if (memory) memorySequences.add(event.seq);
        if (fileHistory) fileHistorySequences.add(event.seq);
        if (
          continuation &&
          source !== undefined &&
          continuationRestricted.has(source)
        ) {
          const prune = events[event.seq - 1];
          if (
            previous &&
            event.sourceEventSeqs?.length === 1 &&
            prune?.type === 'compaction/prune' &&
            prune.data.shadowedSeqs.length === 1 &&
            prune.data.shadowedSeqs[0] === source
          )
            continuationRestricted.delete(source);
          continuationRestricted.add(event.seq);
        } else if (continuationCalls.has(toolCallId)) {
          continuationRestricted.add(event.seq);
        }
        if (restricted) hide(id, event.seq);
        // Earlier memory and vocational results can remain model input or
        // be restated in later assistant text. Brand proof cannot regrant them.
        if (independentData && !isError) {
          hasIndependentData = true;
          if (!brandMedia?.provedResourceResult?.(event.seq)) {
            hasUnprovedIndependentData = true;
            hasCurrentIndependentData = true;
          } else if (
            !previous ||
            currentTurn === undefined ||
            turn >= currentTurn
          ) {
            // A proven native replacement keeps the original execution turn.
            hasCurrentIndependentData = true;
          }
        }
        if (brandDataTool && !isError) {
          const records =
            brandDataTool === brandMedia?.readTool
              ? brandMediaResultSources(content)
              : undefined;
          if (records) {
            brandSources.set(id, records);
            for (const pin of records)
              turnSources.set(brandMediaHistoryKey(pin), pin);
          } else {
            unprovenBrandData = true;
          }
        }
        break;
      }
    }
  }
  return {
    boundaries,
    hidden,
    projectedReplies,
    authorized,
    brandSources,
    brandFrames,
  };
}

export const brandMediaHistoryLimit: typeof ContractBrandMediaHistoryLimit = 256;

function readBrandFrame(
  value: unknown,
  scope: { sessionId: string; grant: string | null } | undefined,
  memoryDigest?: string,
): BrandMediaFrame | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('sessionId' in value) ||
    !('grant' in value) ||
    !('human' in value) ||
    !('replayed' in value) ||
    !('history' in value) ||
    !Array.isArray(value.history) ||
    value.history.length > brandMediaHistoryLimit
  )
    return;
  const history = value.history.flatMap(
    (pin: unknown) => readBrandMediaHistoryProof(pin) ?? [],
  );
  if (history.length !== value.history.length) return;
  const sameSession = value.sessionId === scope?.sessionId;
  const materialOnly =
    sameSession &&
    value.grant === null &&
    value.human === true &&
    (isEmployeeMaterialHistoryCandidate(history) ||
      (history.length === 0 && value.replayed === false));
  const confirmedBrand =
    sameSession &&
    typeof value.grant === 'string' &&
    /^sha256:[a-f0-9]{64}$/u.test(value.grant) &&
    value.human === true;
  return {
    branded: !materialOnly,
    history,
    sameGrant: confirmedBrand && value.grant === scope?.grant,
    ...(confirmedBrand && { confirmedBrand: true as const }),
    replayed: value.replayed === true,
    memoryDigest,
  };
}

export function hasHistoricalBrandProof(proof: unknown): boolean {
  if (proof === undefined || proof === null) return false;
  if (typeof proof !== 'object') return true;
  if ('grant' in proof && proof.grant !== null) return true;
  const replayed = 'replayed' in proof && proof.replayed === true;
  if (!('history' in proof)) return replayed;
  return (
    !('grant' in proof) ||
    !Array.isArray(proof.history) ||
    proof.history.length > brandMediaHistoryLimit ||
    (replayed && proof.history.length === 0) ||
    proof.history.some((pin: unknown) => {
      const source = readBrandMediaHistoryProof(pin);
      return !source || !isMaterialLocator(source);
    })
  );
}

/** The staged Guest nominates locators. The Host validates the complete
 * pin, thread and current authority before the projection can use them. */
export function isEmployeeMaterialHistoryCandidate(
  history: readonly BrandMediaHistoryProof[],
) {
  return history.length > 0 && history.every(isMaterialLocator);
}

export function confirmedFilesOnly(history: readonly BrandMediaHistoryProof[]) {
  return (
    history.length > 0 &&
    history.every((pin) => pin.kind === 'quote' && pin.derived === true)
  );
}

function isMaterialLocator(proof: BrandMediaHistoryProof) {
  if (proof.kind === 'link') return true;
  if (proof.kind !== 'quote') return false;
  if (proof.derived) return derivedFileLocator(proof.encoded) !== undefined;
  const prefix = '[allrice-file:v1:';
  if (!proof.encoded.startsWith(prefix) || !proof.encoded.endsWith(']'))
    return false;
  try {
    return (
      JSON.parse(decodeURIComponent(proof.encoded.slice(prefix.length, -1)))
        ?.pin?.kind === 'material'
    );
  } catch {
    return false;
  }
}

export function derivedFileLocator(encoded: string) {
  const prefix = '[allrice-file:v1:';
  if (!encoded.startsWith(prefix) || !encoded.endsWith(']')) return;
  try {
    const mention = JSON.parse(
      decodeURIComponent(encoded.slice(prefix.length, -1)),
    );
    const pin = mention?.pin;
    if (
      pin?.kind === 'deliverable' &&
      typeof pin.objectId === 'string' &&
      typeof pin.checksum === 'string' &&
      typeof mention.threadId === 'string'
    )
      return JSON.stringify([mention.threadId, pin.objectId, pin.checksum]);
  } catch {
    return;
  }
}

/** The isolated Guest carries locators only. The authenticated Worker
 * resolves and validates each locator using the actual business contracts. */
export function fileInputs(
  content: UserMessage['content'],
  scheduled: boolean,
  allowMixedAttachments: boolean,
) {
  const sources: BrandMediaHistoryProof[] = [];
  const texts: string[] = [];
  if (scheduled) {
    const [batch] = content;
    if (
      content.length !== 1 ||
      batch?.type !== 'text' ||
      batch.text.length > 256_000
    )
      return;
    const marker = 'reminders_json: ';
    const [, , encoded] = batch.text.split('\n');
    if (!encoded?.startsWith(marker)) return;
    try {
      const reminders: unknown = JSON.parse(encoded.slice(marker.length));
      if (!Array.isArray(reminders)) return;
      for (const row of reminders as unknown[]) {
        if (
          !row ||
          typeof row !== 'object' ||
          !('reminder_prompt' in row) ||
          typeof row.reminder_prompt !== 'string'
        )
          return;
        texts.push(row.reminder_prompt);
      }
    } catch {
      return;
    }
  } else {
    for (const block of content) {
      if (block.type === 'text') texts.push(block.text);
      else if (!allowMixedAttachments) return;
    }
  }
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const encoded = line.trim();
      if (encoded.startsWith('[allrice-file:v1:')) {
        if (encoded.length > 2_048 || !encoded.endsWith(']')) return;
        sources.push({ kind: 'quote', encoded });
        continue;
      }
      for (const [matched] of line.matchAll(
        /https?:\/\/[^\s<>"'(){}，。；！？、（）“”‘’《》【】]+/g,
      )) {
        const url = matched.replace(/[.,;!?\]]+$/, '');
        if (url.length > 2_048) continue;
        try {
          const location = new URL(url);
          if (
            (/^\/r\/[a-zA-Z0-9_-]{22}$/u.test(location.pathname) &&
              !location.search &&
              (!location.hash ||
                /^#page=[1-9]\d{0,4}$/u.test(location.hash))) ||
            (location.pathname === '/chatflow' &&
              location.searchParams.has('referenceRevision') &&
              location.searchParams.has('referenceSource') &&
              location.searchParams.has('workspaceId'))
          )
            sources.push({ kind: 'link', url });
        } catch {
          continue;
        }
      }
    }
  }
  return sources;
}

const historyUserInputs = new WeakMap<
  readonly SessionEvent[],
  WeakMap<UserMessage, ReturnType<typeof classifyHistoryUserInput>>
>();

function classifyHistoryUserInput(message: UserMessage, immutable = false) {
  const kind: string = message.source.kind;
  const scheduled = kind === 'schedule';
  let mixed: boolean | undefined;
  let parsed: readonly BrandMediaHistoryProof[] | null | undefined;
  return {
    kind,
    scheduleChange: isNativeScheduleChangeNotice(message),
    files(allowMixedAttachments: boolean) {
      if (
        !scheduled &&
        !allowMixedAttachments &&
        (mixed ??= message.content.some((block) => block.type !== 'text'))
      )
        return;
      if (parsed === undefined) {
        const files = fileInputs(message.content, scheduled, true);
        if (files && immutable) {
          for (const pin of files) Object.freeze(pin);
          Object.freeze(files);
        }
        parsed = files ?? null;
      }
      return parsed ?? undefined;
    },
  };
}

export function readHistoryUserInputs(events: readonly SessionEvent[]) {
  // Native snapshots are deeply immutable. The inspection API also supplies
  // mutable copies, which must classify the current input on each call.
  if (!Object.isFrozen(events)) return classifyHistoryUserInput;
  let inputs = historyUserInputs.get(events);
  if (!inputs) {
    inputs = new WeakMap();
    historyUserInputs.set(events, inputs);
  }
  const snapshotInputs = inputs;
  return (message: UserMessage) => {
    let input = snapshotInputs.get(message);
    if (!input) {
      input = classifyHistoryUserInput(message, true);
      snapshotInputs.set(message, input);
    }
    return input;
  };
}

export function readBrandMediaHistoryProof(
  value: unknown,
): BrandMediaHistoryProof | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  if (
    value.kind === 'quote' &&
    'encoded' in value &&
    typeof value.encoded === 'string' &&
    value.encoded.length <= 2_048
  )
    return {
      kind: 'quote',
      encoded: value.encoded,
      ...('derived' in value &&
        value.derived === true && { derived: true as const }),
    };
  if (
    value.kind === 'link' &&
    'url' in value &&
    typeof value.url === 'string' &&
    value.url.length <= 2_048
  )
    return { kind: 'link', url: value.url };
  if (
    (value.kind === 'topic' || value.kind === 'article') &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length === 36 &&
    'revision' in value &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0
  )
    return { kind: value.kind, id: value.id, revision: value.revision };
}

export function brandMediaHistoryKey(pin: BrandMediaHistoryProof) {
  if (pin.kind === 'quote')
    return (pin.derived ? 'derived:' : 'quote:') + pin.encoded;
  if (pin.kind === 'link') return 'link:' + pin.url;
  return `${pin.kind}:${pin.id}:${pin.revision}`;
}

export function brandMediaResultSources(
  content: readonly { type: string; text?: unknown }[],
): BrandMediaHistoryProof[] | undefined {
  const first = content[0];
  if (
    content.length !== 1 ||
    first?.type !== 'text' ||
    typeof first.text !== 'string'
  )
    return;
  try {
    const data: unknown = JSON.parse(first.text);
    if (!data || typeof data !== 'object' || !('view' in data)) return;
    const items =
      data.view === 'article' && 'article' in data
        ? [data.article]
        : (data.view === 'topics' ||
              data.view === 'articles' ||
              data.view === 'calendar') &&
            'items' in data &&
            Array.isArray(data.items)
          ? data.items
          : undefined;
    if (!items) return;
    const sources: BrandMediaHistoryProof[] = [];
    for (const item of items) {
      if (
        !item ||
        typeof item !== 'object' ||
        !('id' in item) ||
        !('revision' in item)
      )
        return;
      const proof = readBrandMediaHistoryProof({
        id: item.id,
        revision: item.revision,
        kind: data.view === 'topics' ? 'topic' : 'article',
      });
      if (!proof) return;
      sources.push(proof);
    }
    return sources;
  } catch {
    return;
  }
}
