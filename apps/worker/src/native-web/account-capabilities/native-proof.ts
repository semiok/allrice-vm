import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-compaction/types';
import type {
  GenerateOptions,
  ToolSchema,
  UserMessage,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import { DEntryDelegationReturnTextLimit } from '../account-delegation-wire.js';
import { readAccountRecoveryCut } from '../account-pending-recovery.js';
import { isNativeCompactionRecord } from './tool-disclosure.js';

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
  terminal: 'succeeded' | 'failed' | null;
  terminalTurn?: number;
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
  Readonly<{ teamReturn?: true; steered?: true; terminalDetails?: true }>;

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

function nativeRequestScope(source: UserMessage['source']) {
  return source?.kind === 'user' &&
    'rpcId' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'scopeId' in source.principal &&
    typeof source.principal.scopeId === 'string'
    ? source.principal.scopeId
    : undefined;
}

export function matchesNativeRequest(
  source: UserMessage['source'],
  wanted: Pick<NativeInboxLookup, 'requestId' | 'scopeId'>,
) {
  return (
    source?.kind === 'user' &&
    'rpcId' in source &&
    typeof source.rpcId === 'string' &&
    (wanted.requestId === undefined || source.rpcId === wanted.requestId) &&
    (wanted.scopeId === undefined ||
      nativeRequestScope(source) === wanted.scopeId)
  );
}

type NativeInboxInspection = Pick<
  Awaited<ReturnType<Context['sessionController']['inspect']>>,
  'events' | 'inheritedEventCount'
>;

function failedClaimedTurn(
  events: NativeInboxInspection['events'],
  messageId: string,
  prompt?: { after: number; managed: boolean },
) {
  const inbox = {
    'next-turn': [] as string[],
    'next-step': [] as string[],
  };
  let turn: number | undefined;
  let claimed: number | undefined;
  let claims = 0;
  let stepped = false;
  let compactedBeforeStep = false;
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
      claims = 0;
      stepped = false;
      compactedBeforeStep = false;
    }
    if (event.type === 'step/start' && event.data.turn === turn) stepped = true;
    if (
      event.type === 'compaction/start' &&
      event.data.turn === turn &&
      claimed === turn &&
      claims === 1 &&
      !stepped
    )
      compactedBeforeStep = true;
    if (event.type === 'turn/end' && event.data.turn === turn) {
      if (claimed === turn) {
        const reason = event.data.reason.kind;
        const managedBeforeStep = prompt?.managed && !stepped;
        const abortedClaim =
          reason === 'aborted' &&
          managedBeforeStep &&
          !inbox['next-turn'].includes(messageId) &&
          !inbox['next-step'].includes(messageId) &&
          !events.some(
            (later) =>
              later.seq > event.seq &&
              later.type === 'agent/inbox/spliced' &&
              later.data.inserted.some(({ id }) => id === messageId),
          );
        const failed = !prompt
          ? reason !== 'completed' && reason !== 'interrupted'
          : claims === 1 &&
            (abortedClaim ||
              (compactedBeforeStep && reason === 'aborted') ||
              ((compactedBeforeStep || managedBeforeStep) &&
                (reason === 'error' || reason === 'blocked')));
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
    const removed = pending.splice(
      start,
      removedCount,
      ...inserted.map(({ id }) => id),
    );
    // rc.2 claims next-turn at its head while an open turn owns the splice.
    // Queue cancellations instead carry a durable canceled outcome.
    if (
      turn !== undefined &&
      start === 0 &&
      removed.length > 0 &&
      inserted.length === 0 &&
      outcome === undefined
    ) {
      claims += removed.length;
      if (
        removed.length === 1 &&
        removed[0] === messageId &&
        (!prompt || event.seq > prompt.after)
      )
        claimed = turn;
    }
  }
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
  function matchesInput({ id, source }: Input) {
    if (messageId !== undefined && id !== messageId) return false;
    // The runtime schedule plugin extends the native discriminator when loaded.
    const kind: string = String(source?.kind);
    if (wanted.source === 'schedule') return kind === 'schedule';
    if (wanted.source === 'recovery' && kind === 'schedule') return true;
    return matchesNativeRequest(source, wanted);
  }
  const matchesSpliceTarget = (target: 'next-turn' | 'next-step') =>
    wanted.steered !== true || target === 'next-step';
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
  const accepted = insertion ?? input;
  if (!accepted) return null;
  let terminal: Facts['terminal'] = null;
  let terminalTurn: number | undefined;
  if (input) {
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
      terminal =
        ended.data.reason.kind === 'completed' ? 'succeeded' : 'failed';
      if (wanted.terminalDetails) terminalTurn = ended.data.turn;
    }
  } else if (messageId) {
    let failedTurn: number | undefined;
    if (wanted.source === 'delegation' && wanted.teamReturn === true)
      failedTurn = failedClaimedTurn(events, messageId);
    else if (
      wanted.source === 'prompt' &&
      insertion?.type === 'agent/inbox/spliced'
    ) {
      const source = insertion.data.inserted.find(matchesInput)?.source;
      if (
        source?.kind === 'user' &&
        'rpcId' in source &&
        nativeRequestScope(source)
      )
        failedTurn = failedClaimedTurn(inspection.events, messageId, {
          after: insertion.seq,
          managed:
            !!source.principal &&
            'managedTurn' in source.principal &&
            source.principal.managedTurn === 2,
        });
    }
    if (failedTurn !== undefined) {
      terminal = 'failed';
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

export async function readAccountNativeInbox(
  ctx: NativeJournalContext & Pick<Context, 'sessionController'>,
  args: NativeInboxLookup & { id: string },
  signal: AbortSignal,
) {
  const id = args.id as SessionId;
  // A cold inspect fills interrupted turns for display. Only the original
  // persisted events can establish a delegation terminal.
  if (args.source === 'delegation')
    return nativeInboxFacts(
      await readNativeDelegationJournal(ctx, id, signal),
      args,
    );
  const live = ctx.sessions.get(id);
  const snapshot = await ctx.sessionController.inspect(id, signal);
  const facts = nativeInboxFacts(snapshot, args);
  if (!facts) return null;
  if (
    live &&
    (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
  signal.throwIfAborted();
  return facts;
}

/** A complete, flushed journal can attest absence after the original wire
 * scope joined. Any occurrence of the request with a different or ambiguous
 * scope rules out a negative receipt. */
export function nativeDispatchInboxOutcome(
  journal: NativeInboxInspection,
  wanted: {
    source: 'prompt' | 'delegation';
    requestId: string;
    scopeId: string;
  },
) {
  if (journal.events.some((event, index) => event.seq !== index))
    return { kind: 'unknown' as const };
  const receipt = nativeInboxFacts(journal, wanted);
  if (receipt) return { kind: 'accepted' as const, receipt };
  if (
    journal.events.some((event) => {
      if (event.type === 'agent/inbox/spliced')
        return event.data.inserted.some(({ source }) =>
          matchesNativeRequest(source, { requestId: wanted.requestId }),
        );
      return (
        event.type === 'user/message' &&
        matchesNativeRequest(event.data.source, { requestId: wanted.requestId })
      );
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
  claimed ||= wanted.teamReturn === true && facts?.terminal === 'failed';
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

/** Only the completed native turn containing this queue message contributes
 * result text. Later turns, inherited history, reasoning and tool output do not. */
export function nativeDelegationResult(
  inspection: Parameters<typeof nativeInboxFacts>[0],
  messageId: string,
  requestId: string,
  forTeamReturn = false,
) {
  if (
    nativeInboxFacts(inspection, { messageId, requestId, source: 'prompt' })
      ?.terminal !== 'succeeded'
  )
    return null;
  const events = inspection.events.slice(inspection.inheritedEventCount);
  const input = events.findIndex(
    (event) => event.type === 'user/message' && event.data.id === messageId,
  );
  if (input < 0) return null;
  for (
    let index = input + 1, result: string | null = null;
    index < events.length;
    index++
  ) {
    const event = events[index]!;
    if (event.type === 'turn/end') return result;
    if (event.type === 'turn/start') return null;
    if (event.type === 'assistant/message' && !event.data.interrupted) {
      const text = event.data.message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!text) continue;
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
