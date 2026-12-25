import { accountNativePromptRequestId } from '../native-inbox-facts.mjs';
import { isNativeScheduleChangeNotice } from '../native-inbox-facts.mjs';
import { isLiveDirectSubagent } from './subagent-policy.js';
import { inspectNativeSession } from '../native-session-observation.js';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-compaction/types';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-session-persistence';
import type {
  GenerateOptions,
  ToolSchema,
  UserMessage,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import type { DEntryTaskTerminalOutcome } from '@allrice/contracts';
import {
  dEntryMemberCancelRecord,
  DEntryDelegationReturnTextLimit,
} from '../account-delegation-wire.js';
import { readAccountRecoveryCut } from '../account-pending-recovery.js';
import { isNativeContinuationInput } from './session-binding-wire.js';
import {
  isNativeCompactionRecord,
  isNativeTurnAdvisory,
} from './tool-disclosure.js';

export const accountEmployeeToolUnavailable =
  'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE';

export const teamReturnInstruction = '团队任务的结果已返回。';

export function matchesTeamReturnPreference(
  current: { enabled: boolean; revision: number; legacyRevision?: number },
  revision: number,
) {
  return (
    (current.enabled && current.revision === revision) ||
    current.legacyRevision === revision
  );
}

type Facts = Readonly<{
  messageId: string;
  cursor: number;
  observedCursor: number;
  terminal: DEntryTaskTerminalOutcome | null;
  terminalTurn?: number | null;
  coldReminder?: true;
  interruptedSteers?: InterruptedSteerReceipt[];
}>;

type SteerAdmission = Readonly<{
  taskId: string;
  requestId: string;
  scopeId: string;
}>;
export type InterruptedSteerReceipt = SteerAdmission &
  Readonly<{
    messageId: string;
    cursor: number;
  }>;

export type NativeInboxLookup = (
  | Readonly<{
      source: 'prompt' | 'delegation';
      requestId: string;
      scopeId: string;
      messageId?: string;
    }>
  | Readonly<{
      source: 'prompt' | 'schedule' | 'recovery' | 'delegation';
      requestId?: string;
      messageId: string;
      scopeId?: string;
    }>
) &
  Readonly<{
    teamReturn?: true;
    steered?: true;
    continuation?: true;
    nativeRequestId?: string;
    terminalDetails?: true;
    settlement?: {
      cursor: number;
      dispatchScopeId?: string;
      attach?: true;
      steers?: readonly SteerAdmission[];
    };
  }>;

export type NativeDelegationInboxLookup = Readonly<
  | { requestId: string; scopeId: string; messageId?: never; legacy?: never }
  | { requestId: string; scopeId?: never; messageId?: never; legacy: true }
  | {
      requestId: string;
      scopeId?: never;
      messageId: string;
      cursor: number;
      legacy?: never;
    }
> &
  Readonly<{ teamReturn?: true }>;

function nativeRequestScope(source: UserMessage['source'] | undefined) {
  return (source?.kind === 'user' || source?.kind === 'retry') &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'scopeId' in source.principal &&
    typeof source.principal.scopeId === 'string'
    ? source.principal.scopeId
    : undefined;
}

export function matchesNativeRequest(
  source: UserMessage['source'],
  wanted: Pick<
    NativeInboxLookup,
    'requestId' | 'scopeId' | 'continuation' | 'nativeRequestId'
  >,
) {
  const requestId = accountNativePromptRequestId(source);
  return (
    source?.kind === (wanted.continuation ? 'retry' : 'user') &&
    requestId !== undefined &&
    (wanted.requestId === undefined || requestId === wanted.requestId) &&
    (wanted.nativeRequestId === undefined ||
      ('rpcId' in source && source.rpcId === wanted.nativeRequestId)) &&
    (wanted.scopeId === undefined ||
      nativeRequestScope(source) === wanted.scopeId)
  );
}

type NativeInboxInspection = Pick<
  Awaited<ReturnType<typeof inspectNativeSession>>,
  'events' | 'inheritedEventCount'
>;

function matchesInboxSource(
  message: UserMessage,
  wanted: Pick<
    NativeInboxLookup,
    'source' | 'requestId' | 'scopeId' | 'continuation' | 'nativeRequestId'
  >,
) {
  const { source } = message;
  // The schedule plugin registers its discriminator when loaded.
  const schedule = String(source?.kind) === 'schedule';
  if (wanted.continuation)
    return (
      wanted.source === 'prompt' &&
      wanted.requestId !== undefined &&
      isNativeContinuationInput(message) &&
      matchesNativeRequest(source, wanted)
    );
  if (wanted.source === 'schedule') return schedule;
  if (wanted.source === 'recovery' && schedule) return true;
  if (wanted.source === 'recovery' && isNativeContinuationInput(message))
    return matchesNativeRequest(source, { ...wanted, continuation: true });
  return matchesNativeRequest(source, wanted);
}

/** Decode the accepted native message receipts once for the release census. */
export function indexNativeInboxAcceptances({
  events,
  inheritedEventCount,
}: NativeInboxInspection) {
  type Receipt = {
    cursor: number;
    message: UserMessage;
    steered: boolean;
    target?: 'next-turn' | 'next-step';
  };
  const splices = new Map<string, Receipt[]>();
  const delivered = new Map<string, Receipt[]>();
  const requests = new Map<string, Receipt[]>();
  const inherited = new Set<string>();
  function add(byId: typeof splices, id: string, receipt: Receipt) {
    const prior = byId.get(id);
    if (prior) prior.push(receipt);
    else byId.set(id, [receipt]);
  }
  function record(byId: typeof splices, receipt: Receipt) {
    add(byId, receipt.message.id, receipt);
    const requestId = accountNativePromptRequestId(receipt.message.source);
    if (requestId !== undefined) add(requests, requestId, receipt);
  }
  events.forEach((event, offset) => {
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) {
        if (offset < inheritedEventCount) inherited.add(message.id);
        else
          record(splices, {
            cursor: event.seq,
            message,
            steered: event.data.target === 'next-step',
            target: event.data.target,
          });
      }
    } else if (offset >= inheritedEventCount && event.type === 'user/message') {
      record(delivered, {
        cursor: event.seq,
        message: event.data,
        steered: true,
      });
    }
  });
  return (
    wanted: NativeInboxLookup & { messageId: string; requireSplice?: true },
  ) => {
    if (wanted.source === 'prompt' && inherited.has(wanted.messageId)) return;
    const matches = (receipt: Receipt) =>
      (!wanted.steered || receipt.steered) &&
      (receipt.message.source.kind !== 'retry' ||
        receipt.target !== 'next-step') &&
      matchesInboxSource(receipt.message, wanted);
    if (
      wanted.requestId &&
      wanted.source !== 'schedule' &&
      requests
        .get(wanted.requestId)
        ?.some((receipt) =>
          wanted.continuation
            ? receipt.message.id !== wanted.messageId || !matches(receipt)
            : receipt.message.id !== wanted.messageId && matches(receipt),
        )
    )
      return;
    const inserted = splices.get(wanted.messageId) ?? [];
    const consumed = delivered.get(wanted.messageId) ?? [];
    const first =
      inserted.find(matches) ??
      (wanted.requireSplice || wanted.continuation
        ? undefined
        : consumed.find(
            (receipt) =>
              receipt.message.source.kind !== 'retry' && matches(receipt),
          ));
    if (first) return { ...first, occurrences: [...inserted, ...consumed] };
  };
}

function failedClaimedTurn(
  events: NativeInboxInspection['events'],
  messageId: string,
  prompt?: { after: number; managed: boolean; original?: UserMessage },
) {
  const inbox = {
    'next-turn': [] as UserMessage[],
    'next-step': [] as UserMessage[],
  };
  let turn: number | undefined;
  let claimed: number | undefined;
  const claimedBatch: UserMessage[] = [];
  let workClaims = 0;
  let stepped = false;
  let compactedBeforeStep = false;
  let returnedBeforeStep = false;
  for (const event of events) {
    if (prompt && event.type === 'session/end-seed') {
      // Restoring the owner closes any old turn and keeps the pending inbox.
      // A recovered dispatch keeps its original message and acceptance cursor.
      turn = undefined;
      claimed = undefined;
    }
    if (event.type === 'turn/start') {
      turn = event.data.turn;
      claimed = undefined;
      claimedBatch.length = 0;
      workClaims = 0;
      stepped = false;
      compactedBeforeStep = false;
      returnedBeforeStep = false;
    }
    if (event.type === 'step/start' && event.data.turn === turn) stepped = true;
    if (
      event.type === 'compaction/start' &&
      event.data.turn === turn &&
      claimed === turn &&
      workClaims === 1 &&
      !stepped
    )
      compactedBeforeStep = true;
    if (event.type === 'turn/end' && event.data.turn === turn) {
      if (claimed === turn) {
        const reason = event.data.reason.kind;
        if (!prompt) {
          // RC.4 can return the claimed message before emitting the terminal.
          // A returned input still owns its original acceptance and may run.
          if (
            reason !== 'interrupted' &&
            !inbox['next-turn'].some(({ id }) => id === messageId) &&
            !inbox['next-step'].some(({ id }) => id === messageId)
          )
            return turn;
          turn = undefined;
          continue;
        }
        if (
          prompt.original &&
          event.data.reason.kind === 'error' &&
          event.data.reason.error.code === 'MODEL_SWITCH_COMPACTION_FAILED'
        ) {
          const retired =
            workClaims === 1 &&
            !stepped &&
            returnedBeforeStep &&
            !inbox['next-turn'].some(({ id }) => id === messageId) &&
            !inbox['next-step'].some(({ id }) => id === messageId) &&
            !events.some(
              (later) =>
                later.seq > event.seq &&
                later.type === 'agent/inbox/spliced' &&
                later.data.inserted.some(({ id }) => id === messageId),
            );
          return retired ? turn : undefined;
        }
        const managedBeforeStep = prompt.managed && !stepped;
        const discardedClaim =
          reason === 'aborted' &&
          !inbox['next-turn'].some(({ id }) => id === messageId) &&
          !inbox['next-step'].some(({ id }) => id === messageId) &&
          !events.some(
            (later) =>
              later.seq > event.seq &&
              later.type === 'agent/inbox/spliced' &&
              later.data.inserted.some(({ id }) => id === messageId),
          );
        const failed =
          workClaims === 1 &&
          (compactedBeforeStep || managedBeforeStep) &&
          (discardedClaim || reason === 'error' || reason === 'blocked');
        return failed ? turn : undefined;
      }
      turn = undefined;
    }
    if (
      event.type !== 'agent/inbox/spliced' ||
      (!prompt && event.data.target !== 'next-turn')
    )
      continue;
    const { target, start, removedCount = 0, inserted, outcome } = event.data;
    const pending = inbox[target];
    if (start < 0 || start + removedCount > pending.length) return;
    const removed = pending.splice(start, removedCount, ...inserted);
    if (
      prompt?.original &&
      turn !== undefined &&
      claimed === turn &&
      !stepped &&
      target === 'next-turn' &&
      start === 0 &&
      removed.length === 0 &&
      outcome === undefined &&
      workClaims === 1 &&
      claimedBatch.some((message) =>
        isDeepStrictEqual(message, prompt.original),
      ) &&
      isDeepStrictEqual(inserted, claimedBatch)
    )
      returnedBeforeStep = true;
    // rc.2 claims next-turn at its head while an open turn owns the splice.
    // Queue cancellations instead carry a durable canceled outcome.
    if (
      turn !== undefined &&
      start === 0 &&
      removed.length > 0 &&
      inserted.length === 0 &&
      outcome === undefined
    ) {
      claimedBatch.push(...removed);
      const work = removed.filter(
        (message) => !prompt || !isNativeScheduleChangeNotice(message),
      );
      workClaims += work.length;
      if (
        work.length === 1 &&
        work[0]?.id === messageId &&
        (!prompt || event.seq > prompt.after)
      )
        claimed = turn;
    }
  }
}

/** Confirm that this cancellation removed a pending occurrence. Recovery can
 * move that same input in the native inbox before the user stops it. */
function confirmsPendingMemberStop(
  events: NativeInboxInspection['events'],
  marker: number,
  messageId: string,
) {
  const inbox: string[] = [];
  let cancelled = false;
  for (const event of events) {
    if (
      event.type !== 'agent/inbox/spliced' ||
      event.data.target !== 'next-turn'
    )
      continue;
    const { start, removedCount = 0, inserted, outcome } = event.data;
    if (start < 0 || start + removedCount > inbox.length) return false;
    const ids: string[] = inserted.map(({ id }) => id);
    const removed = inbox.splice(start, removedCount, ...ids);
    if (ids.includes(messageId)) cancelled = false;
    else if (event.seq > marker && removed.includes(messageId))
      cancelled = outcome === 'canceled';
  }
  return cancelled;
}

export function nativeInboxFacts(
  inspection: NativeInboxInspection,
  wanted: NativeInboxLookup,
): Facts | null {
  // Seeded history belongs to another Session, even when it reuses the
  // original message id. The accepted cursor is the first actual splice.
  const events = inspection.events.slice(inspection.inheritedEventCount);
  type Event = (typeof events)[number];
  type Input = Extract<Event, { type: 'user/message' }>['data'];
  let messageId = wanted.messageId;
  function matchesInput(message: Input) {
    if (messageId !== undefined && message.id !== messageId) return false;
    return matchesInboxSource(message, wanted);
  }
  const matchesSpliceTarget = (target: 'next-turn' | 'next-step') =>
    wanted.continuation
      ? !wanted.steered && target === 'next-turn'
      : wanted.steered !== true || target === 'next-step';
  if (messageId === undefined) {
    if (
      (wanted.source !== 'prompt' && wanted.source !== 'delegation') ||
      !wanted.requestId ||
      !wanted.scopeId
    )
      return null;
    const matches = new Set<string>();
    for (const event of events) {
      if (
        event.type === 'agent/inbox/spliced' &&
        matchesSpliceTarget(event.data.target)
      ) {
        for (const inserted of event.data.inserted)
          if (matchesInput(inserted)) matches.add(inserted.id);
      } else if (
        wanted.steered === true &&
        event.type === 'user/message' &&
        matchesInput(event.data)
      ) {
        matches.add(event.data.id);
      }
      if (matches.size > 1) return null;
    }
    [messageId] = matches;
    if (!messageId) return null;
  }
  if (
    wanted.source === 'prompt' &&
    inspection.events
      .slice(0, inspection.inheritedEventCount)
      .some(
        (event) =>
          event.type === 'agent/inbox/spliced' &&
          event.data.inserted.some(({ id }) => id === messageId),
      )
  )
    return null;
  const insertion = events.find(
    (event) =>
      event.type === 'agent/inbox/spliced' &&
      matchesSpliceTarget(event.data.target) &&
      event.data.inserted.some(matchesInput),
  );
  const input = events.find(
    (event) => event.type === 'user/message' && matchesInput(event.data),
  );
  const accepted = insertion ?? (wanted.continuation ? undefined : input);
  if (!accepted) return null;
  if (
    wanted.continuation &&
    ((input && input.seq <= accepted.seq) ||
      inspection.events.some((event, index) => {
        const conflicting = (message: Input) =>
          accountNativePromptRequestId(message.source) === wanted.requestId &&
          (index < inspection.inheritedEventCount || !matchesInput(message));
        if (event.type === 'agent/inbox/spliced')
          return event.data.inserted.some(
            (message) =>
              conflicting(message) ||
              (accountNativePromptRequestId(message.source) ===
                wanted.requestId &&
                !matchesSpliceTarget(event.data.target)),
          );
        return event.type === 'user/message' && conflicting(event.data);
      }))
  )
    return null;
  let terminal: Facts['terminal'] = null;
  let terminalTurn: number | null | undefined;
  const memberAttempt =
    wanted.source === 'delegation' &&
    wanted.teamReturn !== true &&
    wanted.settlement?.cursor === accepted.seq
      ? wanted.settlement.dispatchScopeId
      : undefined;
  const acceptedSource =
    insertion?.type === 'agent/inbox/spliced'
      ? insertion.data.inserted.find(matchesInput)?.source
      : input?.type === 'user/message'
        ? input.data.source
        : undefined;
  const memberCancellation = (
    turnStart: number | null,
    after: number,
    before: number,
  ) =>
    memberAttempt !== undefined &&
    nativeRequestScope(acceptedSource) === memberAttempt &&
    events.find((event) => {
      if (event.seq <= after || event.seq >= before) return false;
      const {
        type,
        ignorable,
        data,
      }: { type: string; ignorable?: true; data: unknown } = event;
      return (
        type === dEntryMemberCancelRecord &&
        ignorable === true &&
        data !== null &&
        typeof data === 'object' &&
        'attemptId' in data &&
        data.attemptId === memberAttempt &&
        'messageId' in data &&
        data.messageId === messageId &&
        'turnStart' in data &&
        data.turnStart === turnStart
      );
    });
  if (input?.type === 'user/message') {
    const start = events.findLast(
      (event) =>
        event.seq < input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    const ended = events.find(
      (event) =>
        event.seq > input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    if (
      start?.type === 'turn/start' &&
      ended?.type === 'turn/end' &&
      ended.data.turn === start.data.turn &&
      (wanted.source !== 'delegation' ||
        ended.data.reason.kind !== 'interrupted')
    ) {
      const reason = ended.data.reason;
      terminal = reason.kind === 'completed' ? 'succeeded' : 'failed';
      if (
        reason.kind === 'aborted' &&
        reason.reason.kind === 'user' &&
        memberCancellation(start.seq, input.seq, ended.seq)
      )
        terminal = 'cancelled';
      if (wanted.terminalDetails) terminalTurn = ended.data.turn;
    }
  } else if (messageId) {
    let failedTurn: number | undefined;
    if (wanted.source === 'delegation')
      failedTurn = failedClaimedTurn(events, messageId);
    else if (
      wanted.source === 'prompt' &&
      insertion?.type === 'agent/inbox/spliced'
    ) {
      const acceptedInput = insertion.data.inserted.find(matchesInput);
      const source = acceptedInput?.source;
      if (
        (source?.kind === 'user' || source?.kind === 'retry') &&
        'rpcId' in source &&
        nativeRequestScope(source)
      )
        failedTurn = failedClaimedTurn(inspection.events, messageId, {
          after: insertion.seq,
          original: acceptedInput,
          managed:
            !!source.principal &&
            'managedTurn' in source.principal &&
            source.principal.managedTurn === 2,
        });
    }
    const pendingStop = memberCancellation(null, accepted.seq, Infinity);
    if (
      pendingStop &&
      confirmsPendingMemberStop(events, pendingStop.seq, messageId)
    ) {
      terminal = 'cancelled';
      if (wanted.terminalDetails) terminalTurn = null;
    } else if (failedTurn !== undefined) {
      terminal = 'failed';
      const start = events.find(
        (event) =>
          event.type === 'turn/start' && event.data.turn === failedTurn,
      );
      const end = events.find(
        (event) => event.type === 'turn/end' && event.data.turn === failedTurn,
      );
      if (
        start &&
        end?.type === 'turn/end' &&
        end.data.reason.kind === 'aborted' &&
        end.data.reason.reason.kind === 'user' &&
        memberCancellation(start.seq, start.seq, end.seq)
      )
        terminal = 'cancelled';
      if (wanted.terminalDetails) terminalTurn = failedTurn;
    }
  }
  return {
    messageId,
    cursor: accepted.seq,
    observedCursor: events.at(-1)!.seq,
    terminal,
    ...(terminalTurn !== undefined && { terminalTurn }),
  };
}

type NativeJournalContext = Pick<Context, 'sessionPersistence'> & {
  sessions: Pick<SessionStore, 'get' | 'flush'>;
};

function terminalReminderIds(
  journal: NativeInboxInspection,
  fact: Facts,
  dispatchScopeId?: string,
): ReadonlyMap<string, number> {
  const { events, inheritedEventCount } = journal;
  const offered = events[fact.cursor];
  if (
    offered?.type !== 'agent/inbox/spliced' ||
    offered.seq < inheritedEventCount ||
    !offered.data.inserted.some(
      ({ id, source }) =>
        id === fact.messageId &&
        (dispatchScopeId === undefined ||
          nativeRequestScope(source) === dispatchScopeId),
    ) ||
    events.some((event, index) => event.seq !== index)
  )
    return new Map();
  const input = events.find(
    (event) =>
      event.type === 'user/message' && event.data.id === fact.messageId,
  );
  if (
    !input ||
    input.seq <= fact.cursor ||
    events.some(
      (event) =>
        event.seq > input.seq &&
        event.type === 'user/message' &&
        event.data.id === fact.messageId,
    )
  )
    return new Map();
  return remindersAfterInput(events, input.seq, fact.terminalTurn ?? undefined);
}

function remindersAfterInput(
  events: NativeInboxInspection['events'],
  inputSeq: number,
  turn: number | undefined,
): ReadonlyMap<string, number> {
  const ids = new Map<string, number>();
  for (let index = inputSeq + 1; index < events.length; index++) {
    const event = events[index]!;
    if (event.type === 'turn/start') return new Map();
    if (event.type === 'turn/end') {
      if (event.data.turn !== turn || event.data.reason.kind === 'interrupted')
        return new Map();
      break;
    }
    const result = events[index - 1]!;
    // rc.2 appends the result, then each additional context, synchronously.
    // The repeat plugin prepends its notice. The result itself stores no IDs.
    if (
      result.type !== 'tool/result' ||
      result.data.turn !== turn ||
      event.type !== 'agent/inbox/spliced' ||
      event.data.target !== 'next-step' ||
      event.data.removedCount ||
      event.data.inserted.length !== 1
    )
      continue;
    const message = event.data.inserted[0]!;
    if (
      message.source?.kind !== 'repeat-tool-reminder' ||
      message.source.form !== 'notice'
    )
      continue;
    const callSeq = result.sourceEventSeqs?.[0];
    const call = callSeq === undefined ? undefined : events[callSeq];
    if (
      call?.type === 'tool/call' &&
      call.seq > inputSeq &&
      call.seq < result.seq &&
      call.data.turn === result.data.turn &&
      call.data.step === result.data.step &&
      call.data.callId === result.data.message.toolCallId
    )
      ids.set(message.id, event.seq);
  }
  if (ids.size) {
    // A reused ID or a reminder already delivered into history is ambiguous.
    for (const event of events) {
      if (event.type === 'user/message') ids.delete(event.data.id);
      if (event.type === 'agent/inbox/spliced')
        for (const { id } of event.data.inserted)
          if (ids.has(id) && ids.get(id) !== event.seq) ids.delete(id);
    }
  }
  return ids;
}

function hasRepeatNotice(agent: Agent) {
  return agent.inbox.nextStep.some(
    ({ source }) =>
      source?.kind === 'repeat-tool-reminder' && source.form === 'notice',
  );
}

export function isAdmittedSteer(
  message: UserMessage,
  admission: Pick<SteerAdmission, 'requestId' | 'scopeId'>,
  target: string,
) {
  const { source } = message;
  return (
    matchesNativeRequest(source, admission) &&
    source.kind === 'user' &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'steerTargetMessageId' in source.principal &&
    source.principal.steerTargetMessageId === target
  );
}

function isInterruptedSteer(
  message: UserMessage,
  receipt: InterruptedSteerReceipt,
) {
  const { source } = message;
  return (
    source.kind === 'user' &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'interruptedSteer' in source.principal &&
    source.principal.interruptedSteer === receipt.taskId
  );
}

/** Read a one-way transfer from the stopped turn back to its original A4
 * ticket. Claiming, editing or ordinary inbox cancellation grants no retry. */
function interruptedSteerCuts(
  journal: NativeInboxInspection,
  fact: Facts,
  admitted: readonly SteerAdmission[],
) {
  const pending = {
    'next-turn': [] as UserMessage[],
    'next-step': [] as UserMessage[],
  };
  const byScope = new Map(admitted.map((steer) => [steer.scopeId, steer]));
  const cuts = new Map<
    string,
    {
      receipt: InterruptedSteerReceipt;
      marked: boolean;
      transferred: boolean;
    }
  >();
  if (fact.terminal !== 'failed' || !admitted.length) return cuts;
  const { events, inheritedEventCount } = journal;
  if (events.some(({ seq }, index) => seq !== index)) return cuts;
  // A verified terminal identifies the same turn even when its root
  // failed before appending the claimed input as user/message.
  const startTurn = events.find(
    (event) =>
      event.seq > fact.cursor &&
      event.type === 'turn/start' &&
      event.data.turn === fact.terminalTurn,
  );
  if (!startTurn) return cuts;
  const end = events.find(
    (event) =>
      event.seq > startTurn.seq &&
      (event.type === 'turn/start' || event.type === 'turn/end'),
  );
  if (
    end?.type !== 'turn/end' ||
    end.data.turn !== fact.terminalTurn ||
    !['aborted', 'error', 'blocked'].includes(end.data.reason.kind)
  )
    return cuts;
  const seen = new Set<string>();
  const seenScopes = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'user/message') cuts.delete(event.data.id);
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount = 0, inserted, outcome } = event.data;
    const queue = pending[target];
    if (start < 0 || start + removedCount > queue.length) return new Map();
    const removed = queue.splice(start, removedCount, ...inserted);
    const replacement =
      removed.length === 1 &&
      inserted.length === 1 &&
      removed[0]?.id === inserted[0]?.id
        ? inserted[0]
        : undefined;
    const replacing = replacement && cuts.get(replacement.id);
    const marker =
      replacement &&
      replacing &&
      !replacing.marked &&
      event.seq > end.seq &&
      target === 'next-step' &&
      outcome === 'canceled' &&
      isDeepStrictEqual(replacement.content, removed[0]?.content) &&
      isAdmittedSteer(replacement, replacing.receipt, fact.messageId) &&
      isInterruptedSteer(replacement, replacing.receipt)
        ? replacement
        : undefined;
    if (marker && replacing) {
      replacing.marked = true;
      continue;
    }
    for (const message of removed) {
      const cut = cuts.get(message.id);
      if (!cut) continue;
      if (
        cut.marked &&
        event.seq > end.seq &&
        outcome === 'canceled' &&
        target === 'next-step' &&
        !inserted.length
      )
        cut.transferred = true;
      else cuts.delete(message.id);
    }
    for (const message of inserted) {
      if (seen.has(message.id)) {
        cuts.delete(message.id);
        continue;
      }
      seen.add(message.id);
      if (
        target !== 'next-step' ||
        event.seq <= startTurn.seq ||
        event.seq >= end.seq ||
        event.seq < inheritedEventCount
      )
        continue;
      const admitting = byScope.get(nativeRequestScope(message.source) ?? '');
      if (!admitting || !isAdmittedSteer(message, admitting, fact.messageId))
        continue;
      const prior = seenScopes.get(admitting.scopeId);
      if (prior) {
        cuts.delete(prior);
        continue;
      }
      seenScopes.set(admitting.scopeId, message.id);
      cuts.set(message.id, {
        receipt: { ...admitting, messageId: message.id, cursor: event.seq },
        marked: false,
        transferred: false,
      });
    }
  }
  return cuts;
}

function markInterruptedSteer(
  agent: Agent,
  message: UserMessage,
  taskId: string,
) {
  const { source } = message;
  if (
    source.kind !== 'user' ||
    !('rpcId' in source) ||
    source.principal?.kind !== 'allrice-d-entry'
  )
    return false;
  return agent.inbox.replace(message.id, {
    ...message,
    source: {
      ...source,
      principal: { ...source.principal, interruptedSteer: taskId },
    } as typeof source,
  });
}

async function transferInterruptedSteers(
  ctx: Parameters<typeof retireNativeReminders>[0],
  agent: Agent | undefined,
  journal: NativeInboxInspection,
  fact: Facts,
  steers: readonly SteerAdmission[],
  signal: AbortSignal,
) {
  const receipts: InterruptedSteerReceipt[] = [];
  const cuts = interruptedSteerCuts(journal, fact, steers);
  let cursor = fact.observedCursor;
  for (const cut of cuts.values()) {
    if (cut.transferred) {
      receipts.push(cut.receipt);
      continue;
    }
    if (
      !agent ||
      agent.status !== 'idle' ||
      ctx.agents.get(agent.id) !== agent ||
      ctx.sessions.get(agent.id) !== agent.session ||
      agent.session.seq !== cursor + 1
    )
      continue;
    const message = agent.inbox.nextStep.find(
      ({ id }) => id === cut.receipt.messageId,
    );
    if (!message || !isAdmittedSteer(message, cut.receipt, fact.messageId))
      continue;
    signal.throwIfAborted();
    if (!cut.marked) {
      if (!markInterruptedSteer(agent, message, cut.receipt.taskId)) continue;
      cursor++;
    }
    if (
      agent.status !== 'idle' ||
      ctx.agents.get(agent.id) !== agent ||
      ctx.sessions.get(agent.id) !== agent.session ||
      agent.session.seq !== cursor + 1 ||
      !agent.inbox.remove(message.id)
    )
      break;
    cursor++;
    receipts.push(cut.receipt);
  }
  if (
    agent &&
    cursor !== fact.observedCursor &&
    !(await ctx.sessions.flush(agent.session))
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  return receipts;
}

async function retireNativeReminders(
  ctx: NativeJournalContext & Pick<Context, 'agents' | 'get'>,
  agent: Agent,
  observedCursor: number,
  ids: ReadonlyMap<string, number>,
) {
  const { id, session } = agent;
  if (
    agent !== ctx.agents.get(id) ||
    agent.status !== 'idle' ||
    session !== ctx.sessions.get(id) ||
    session.seq !== observedCursor + 1
  )
    return false;
  let cursor = observedCursor;
  for (const message of agent.inbox.nextStep) {
    if (agent.status !== 'idle' || session.seq !== cursor + 1) break;
    if (
      ids.has(message.id) &&
      message.source?.kind === 'repeat-tool-reminder' &&
      message.source.form === 'notice' &&
      agent.inbox.remove(message.id)
    )
      cursor++;
  }
  if (cursor !== observedCursor && !(await ctx.sessions.flush(session)))
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  return ctx.sessions.get(id) === session;
}

/** Goal and child owners may be waiting for their own inbox to empty before
 * they can produce an A4 receipt. Retire only this live driver's last turn's
 * persisted notice. Ordinary root settlement uses the A4 witness instead. */
async function retireOwnedTerminalReminders(
  ctx: NativeJournalContext & Pick<Context, 'agents' | 'get'>,
  agent: Agent,
  signal: AbortSignal,
) {
  const parentId = agent.session.header.parentSession;
  const parent = parentId && ctx.agents.get(parentId);
  const child = parent && isLiveDirectSubagent(ctx, agent, parent);
  const { events, inheritedEventCount } = await readNativeDelegationJournal(
    ctx,
    agent.id,
    signal,
  );
  if (events.some(({ seq }, index) => seq !== index)) return;
  const boundaries = events.filter(
    (event) =>
      event.seq >= inheritedEventCount &&
      (event.type === 'turn/start' || event.type === 'turn/end'),
  );
  const end = boundaries.at(-1);
  const start = boundaries.at(-2);
  if (
    end?.type !== 'turn/end' ||
    start?.type !== 'turn/start' ||
    end.data.turn !== start.data.turn ||
    end.data.reason.kind === 'interrupted'
  )
    return;
  const input = events
    .slice(start.seq + 1, end.seq)
    .find(
      (event) =>
        event.type === 'user/message' &&
        (child || event.data.source.kind === 'goal'),
    );
  if (!input) return;
  const ids = remindersAfterInput(events, input.seq, end.data.turn);
  signal.throwIfAborted();
  if (
    ids.size &&
    !(await retireNativeReminders(ctx, agent, events.at(-1)!.seq, ids))
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
}

export async function readNativeDelegationJournal(
  ctx: NativeJournalContext,
  id: SessionId,
  signal: AbortSignal,
) {
  const live = ctx.sessions.get(id);
  if (live && !(await ctx.sessions.flush(live)))
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  const stored = await ctx.sessionPersistence.open(id, 'read', { signal });
  try {
    const { events } = await stored.read(0, undefined, { signal });
    if (stored.header.id !== id || live !== ctx.sessions.get(id))
      throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
    signal.throwIfAborted();
    return { events, inheritedEventCount: stored.inheritedEventCount };
  } finally {
    await stored.close();
  }
}

/** The observer and baseline share the authorized Session address. Changes
 * arriving during the cold read invalidate the cut before it can attach. */
async function observeColdInbox(
  controller: Context['sessionController'],
  sessionId: SessionId,
  signal: AbortSignal,
) {
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const observations = controller.observeProjections({ sessionId }, active);
  const projection = observations[Symbol.asyncIterator]();
  let changed = false;
  let update: Promise<unknown> | undefined;
  let view: Awaited<ReturnType<typeof controller.projections>> | undefined;
  try {
    const opened = await projection.next();
    if (opened.done || opened.value.type !== 'ready') return;
    update = projection.next().then(
      (frame) => {
        changed = !frame.done;
      },
      () => {
        changed = !active.aborted;
      },
    );
    // observeState starts with a complete sample, including its own cursor.
    for await (const state of controller.observeState({ sessionId }, active)) {
      if (!state.active && !state.running && state.queue === null) {
        const observed = await controller.projections({ sessionId }, active);
        if (observed?.kind === 'sequenced' && observed.asOfSeq === state.cursor)
          view = observed;
      }
      break;
    }
  } finally {
    stop.abort();
    await update;
    await projection.return?.();
  }
  signal.throwIfAborted();
  return changed ? undefined : view;
}

export async function readAccountNativeInbox(
  ctx: NativeJournalContext &
    Pick<Context, 'agents' | 'sessionQuery' | 'sessionController' | 'get'>,
  args: NativeInboxLookup & { id: string },
  signal: AbortSignal,
): Promise<Facts | null> {
  const id = args.id as SessionId;
  const settlement = args.settlement;
  const live = ctx.sessions.get(id);
  // A cold inspect fills interrupted turns for display. Only the original
  // persisted events can establish a delegation or cold settlement terminal.
  const raw = args.source === 'delegation' || (settlement && !live);
  const snapshot = raw
    ? await readNativeDelegationJournal(ctx, id, signal)
    : await inspectNativeSession(ctx, id, signal);
  const facts = nativeInboxFacts(snapshot, args);
  if (!facts) return null;
  if (
    !raw &&
    live &&
    (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  signal.throwIfAborted();
  if (
    !settlement ||
    args.messageId !== facts.messageId ||
    settlement.cursor !== facts.cursor ||
    facts.terminalTurn == null
  )
    return facts;

  const sameTerminal = (journal: NativeInboxInspection) => {
    const current = nativeInboxFacts(journal, args);
    return current &&
      current.cursor === facts.cursor &&
      current.terminalTurn === facts.terminalTurn &&
      current.terminal === facts.terminal
      ? current
      : null;
  };
  let agent = ctx.agents.get(id);
  if (
    agent &&
    (agent.status !== 'idle' ||
      (!hasRepeatNotice(agent) && !settlement.steers?.length))
  )
    return facts;
  let journal = raw
    ? snapshot
    : await readNativeDelegationJournal(ctx, id, signal);
  let persisted = sameTerminal(journal);
  if (!persisted) return null;
  let ids = terminalReminderIds(journal, persisted, settlement.dispatchScopeId);
  let coldReminder = false;
  if (!agent) {
    const candidates = new Set([
      ...ids.keys(),
      ...Array.from(
        interruptedSteerCuts(
          journal,
          persisted,
          settlement.steers ?? [],
        ).values(),
      )
        .filter((cut) => !cut.transferred)
        .map(({ receipt }) => receipt.messageId),
    ]);
    function isCandidate(item: unknown) {
      return (
        item !== null &&
        typeof item === 'object' &&
        'id' in item &&
        typeof item.id === 'string' &&
        candidates.has(item.id)
      );
    }
    const isRepairable = (item: unknown) =>
      isCandidate(item) || isNativeScheduleChangeNotice(item);
    // Attach only to repair the exact pending items proven by the raw cut.
    if (candidates.size) {
      const view = await observeColdInbox(ctx.sessionController, id, signal);
      const inbox = view?.kind === 'sequenced' ? view.values.inbox : undefined;
      const attachable =
        view?.kind === 'sequenced' &&
        view.asOfSeq === persisted.observedCursor &&
        inbox &&
        inbox['next-turn'].every(isNativeScheduleChangeNotice) &&
        inbox['next-step'].some(isCandidate) &&
        inbox['next-step'].every(isRepairable) &&
        !ctx.sessions.get(id);
      if (attachable && settlement.attach === true) {
        signal.throwIfAborted();
        const attached = await ctx.sessionController.resolveAgent(id);
        signal.throwIfAborted();
        if ('error' in attached) return null;
        agent = attached.agent;
        journal = await readNativeDelegationJournal(ctx, id, signal);
        persisted = sameTerminal(journal);
        if (!persisted) return null;
        ids = terminalReminderIds(
          journal,
          persisted,
          settlement.dispatchScopeId,
        );
        if (
          attached.agent.inbox.nextTurn.some(
            (item) => !isNativeScheduleChangeNotice(item),
          ) ||
          attached.agent.inbox.nextStep.some((item) => !isRepairable(item))
        )
          agent = undefined;
      } else if (attachable) coldReminder = true;
    }
  }
  signal.throwIfAborted();
  if (agent && ids.size) {
    if (
      !(await retireNativeReminders(ctx, agent, persisted.observedCursor, ids))
    )
      return null;
    if (settlement.steers?.length) {
      journal = await readNativeDelegationJournal(ctx, id, signal);
      persisted = sameTerminal(journal);
      if (!persisted) return null;
    }
  }
  const interruptedSteers = settlement.steers?.length
    ? await transferInterruptedSteers(
        ctx,
        agent,
        journal,
        persisted,
        settlement.steers,
        signal,
      )
    : [];
  signal.throwIfAborted();
  return {
    ...persisted,
    ...(coldReminder && { coldReminder: true }),
    ...(interruptedSteers.length && { interruptedSteers }),
  };
}

/** A complete, flushed journal can attest absence after the original wire
 * scope joined. Any occurrence of the request with a different or ambiguous
 * scope rules out a negative receipt. */
export function nativeDispatchInboxOutcome(
  journal: NativeInboxInspection,
  wanted: {
    source: 'prompt' | 'delegation';
    requestId: string;
    nativeRequestId?: string;
    scopeId: string;
    continuation?: true;
  },
) {
  if (journal.events.some((event, index) => event.seq !== index))
    return { kind: 'unknown' as const };
  const receipt = nativeInboxFacts(journal, wanted);
  if (receipt) return { kind: 'accepted' as const, receipt };
  const wireRequestId = wanted.nativeRequestId ?? wanted.requestId;
  const hasNativeRequest = ({ source }: UserMessage) =>
    (source.kind === 'user' || source.kind === 'retry') &&
    'rpcId' in source &&
    source.rpcId === wireRequestId;
  if (
    journal.events.some((event) => {
      if (event.type === 'agent/inbox/spliced')
        return event.data.inserted.some(hasNativeRequest);
      return event.type === 'user/message' && hasNativeRequest(event.data);
    })
  )
    return { kind: 'unknown' as const };
  return { kind: 'not-accepted' as const };
}

export function nativeDelegationReceipt(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  wanted: NativeDelegationInboxLookup,
  nativeSessionId?: string,
) {
  if (
    !/^[a-f0-9]{64}$/.test(wanted.requestId) ||
    (wanted.messageId === undefined &&
      !wanted.scopeId &&
      wanted.legacy !== true)
  )
    return null;
  const messages = new Set<string>();
  let claimed = false;
  for (const event of inspection.events.slice(inspection.inheritedEventCount)) {
    const inputs =
      event.type === 'agent/inbox/spliced'
        ? event.data.inserted
        : event.type === 'user/message'
          ? [event.data]
          : [];
    for (const { id, source } of inputs) {
      if (
        (wanted.messageId === undefined || id === wanted.messageId) &&
        (wanted.legacy !== true || nativeRequestScope(source)) &&
        matchesNativeRequest(source, wanted)
      ) {
        messages.add(id);
        if (event.type === 'user/message') claimed = true;
      }
    }
  }
  if (messages.size !== 1) return null;
  const facts = nativeInboxFacts(inspection, {
    messageId: [...messages][0]!,
    source: 'delegation',
    requestId: wanted.requestId,
    scopeId: wanted.scopeId,
    teamReturn: wanted.teamReturn,
  });
  if (wanted.messageId !== undefined && facts?.cursor !== wanted.cursor)
    return null;
  claimed ||= facts?.terminal === 'failed';
  const recoveryCut =
    !claimed &&
    nativeSessionId !== undefined &&
    wanted.messageId !== undefined &&
    wanted.cursor !== undefined &&
    readAccountRecoveryCut(inspection, {
      nativeSessionId,
      messageId: wanted.messageId,
      requestId: wanted.requestId,
      cursor: wanted.cursor,
    });
  return (
    facts && {
      ...facts,
      claimed,
      ...(recoveryCut && {
        recoveryCut: {
          kind: recoveryCut.kind,
          checkpointId: recoveryCut.checkpointId,
        },
      }),
    }
  );
}

export function nativeDelegationIssuer(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  callId: string,
) {
  const events = inspection.events.slice(inspection.inheritedEventCount);
  const call = events.findLastIndex(
    (event) =>
      event.type === 'tool/call' &&
      event.data.callId === callId &&
      event.data.name === 'delegate_to_colleague',
  );
  if (
    call < 0 ||
    events
      .slice(call + 1)
      .some(
        (event) =>
          event.type === 'turn/end' ||
          event.type === 'turn/start' ||
          (event.type === 'tool/result' &&
            event.data.message.toolCallId === callId),
      )
  )
    return null;
  let firstUserMessageId: string | null = null;
  for (let index = call - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === 'turn/end') return null;
    if (event.type === 'turn/start') return firstUserMessageId;
    if (event.type === 'user/message') {
      const { source, id } = event.data;
      // These rc.2 projections can follow the actual inbox message in the
      // same step. Steered direct user prompts share the running root turn,
      // so keep scanning back to turn/start and anchor to the first user
      // message (R) while still rejecting any non-user/subagent input.
      if (
        (source.kind === 'model-selection' && source.form === 'notice') ||
        isNativeCompactionRecord(event) ||
        (source.kind === 'repeat-tool-reminder' &&
          source.form === 'notice' &&
          typeof source.summary === 'string') ||
        [
          'runtime-context',
          'skill-catalog',
          'skill-invocation',
          'time-context',
        ].includes(source.kind)
      )
        continue;
      if (
        source?.kind === 'user' &&
        'rpcId' in source &&
        typeof source.rpcId === 'string'
      ) {
        firstUserMessageId = id;
        continue;
      }
      return null;
    }
  }
  return null;
}

/** The Host supplies a committed succeeded receipt for historical status reads.
 * Live Team return additionally proves the original native request identity. */
export function nativeDelegationResult(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  messageId: string,
  requestId: string,
  forTeamReturn = false,
  allowResult?: (assistantId: string) => boolean,
) {
  if (
    forTeamReturn &&
    nativeInboxFacts(inspection, { messageId, requestId, source: 'prompt' })
      ?.terminal !== 'succeeded'
  )
    return null;
  const events = inspection.events.slice(inspection.inheritedEventCount);
  const isInput = (event: (typeof events)[number]) =>
    event.type === 'user/message' &&
    event.data.id === messageId &&
    !isNativeTurnAdvisory(event.data);
  const input = events.findIndex(isInput);
  if (input < 0 || events.findLastIndex(isInput) !== input) return null;
  const start = events.findLast(
    (event, index) =>
      index < input &&
      (event.type === 'turn/start' || event.type === 'turn/end'),
  );
  if (start?.type !== 'turn/start') return null;
  const turn = start.data.turn;
  for (
    let index = input + 1, result: string | null = null;
    index < events.length;
    index++
  ) {
    const event = events[index]!;
    if (event.type === 'turn/end')
      return event.data.turn === turn && event.data.reason.kind === 'completed'
        ? result
        : null;
    if (event.type === 'turn/start') return null;
    if (
      event.type === 'assistant/message' &&
      event.data.turn === turn &&
      !event.data.interrupted
    ) {
      const text = event.data.message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!text) continue;
      if (allowResult && !allowResult(event.data.message.id)) {
        result = null;
        continue;
      }
      if (!forTeamReturn) result = text.slice(0, 2048);
      else if (text.length <= DEntryDelegationReturnTextLimit) result = text;
      else {
        const omitted = '\n… 中间内容已省略，完整结果见同事会话 …\n';
        const head = Math.floor(
          (DEntryDelegationReturnTextLimit - omitted.length) / 2,
        );
        result =
          text.slice(0, head) +
          omitted +
          text.slice(
            -(DEntryDelegationReturnTextLimit - head - omitted.length),
          );
      }
    }
  }
  return null;
}

const modelDispatchTools = new WeakMap<
  AbortSignal,
  { sessionId: string; tools: readonly ToolSchema[] }
>();

export function accountEmployeeDispatchTools(request: GenerateOptions) {
  const snapshot =
    !request.purpose &&
    request.signal &&
    modelDispatchTools.get(request.signal);
  return snapshot && snapshot.sessionId === request.sessionId
    ? snapshot.tools
    : (request.tools ?? []);
}

export function installAccountEmployeeDispatchProof(ctx: Context) {
  const reminderLifetime = new AbortController();
  const reminderChecks = new Map<Agent, Promise<void>>();
  ctx.effect(() => async () => {
    reminderLifetime.abort();
    await Promise.allSettled(reminderChecks.values());
  });
  ctx.on(
    'agent/status',
    ({ agent, status }) => {
      if (
        status !== 'idle' ||
        !hasRepeatNotice(agent) ||
        reminderChecks.has(agent)
      )
        return;
      // This module is also compiled against the reduced Web session service.
      const sessions: unknown = ctx.get('sessions');
      if (
        !sessions ||
        typeof sessions !== 'object' ||
        !('get' in sessions) ||
        typeof sessions.get !== 'function' ||
        !('flush' in sessions) ||
        typeof sessions.flush !== 'function'
      )
        return;
      const native = {
        sessions: sessions as NativeJournalContext['sessions'],
        agents: ctx.agents,
        get: ctx.get.bind(ctx),
        sessionPersistence: ctx.sessionPersistence,
      };
      const { signal } = reminderLifetime;
      const check = (async () => {
        while (
          !signal.aborted &&
          ctx.agents.get(agent.id) === agent &&
          agent.status === 'idle' &&
          hasRepeatNotice(agent)
        ) {
          try {
            await retireOwnedTerminalReminders(native, agent, signal);
            return;
          } catch {
            // A failed persistence read can leave a child or Goal waiting
            // even though there will be no further driver event to wake it.
            if (signal.aborted) return;
            await delay(1_000, undefined, { signal, ref: false }).catch(
              () => {},
            );
          }
        }
      })()
        .catch(() => {
          if (!signal.aborted)
            ctx.logger.warn('D_ENTRY_ACCOUNT_NATIVE_REMINDER_UNCONFIRMED');
        })
        .finally(() => reminderChecks.delete(agent));
      reminderChecks.set(agent, check);
    },
    { global: true },
  );
  ctx.on(
    'llm/stream',
    async function* (request, next) {
      const { signal, sessionId, tools, purpose } = request;
      if (!signal || !sessionId || purpose) {
        yield* next();
        return;
      }
      if (modelDispatchTools.has(signal))
        throw Error(accountEmployeeToolUnavailable);
      // The adapter can receive historical declarations with deferLoading.
      // Keep the exact tools from this admitted native request for the projection.
      modelDispatchTools.set(signal, { sessionId, tools: tools ?? [] });
      try {
        yield* next();
      } finally {
        modelDispatchTools.delete(signal);
      }
    },
    { prepend: true },
  );
}
