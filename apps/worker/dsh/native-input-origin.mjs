import { accountNativePromptRequestId } from './native-inbox-facts.mjs';
import { isNativeScheduleChangeNotice } from './native-inbox-facts.mjs';
import { hasDirectNativeParent } from './allrice-agent-tree.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isNativeRuntimeContext } from './allrice-native-run-journal.mjs';
import { isNativeOrdinaryRoot, original } from './native-object-identity.mjs';
import { isNativeScheduleMutation } from './native-tool-proof.mjs';

function nativeOriginInput(source) {
  return ['user', 'retry', 'agent-message', 'subagent-settled'].includes(
    source?.kind,
  );
}

function isNativeRpcPrompt(source) {
  return source?.kind === 'user' && typeof source.rpcId === 'string';
}

export function isNativeContinuationInput({ source, content }) {
  return (
    source?.kind === 'retry' &&
    typeof source.rpcId === 'string' &&
    source.rpcId.length > 0 &&
    source.principal?.kind === 'allrice-d-entry' &&
    typeof source.principal.scopeId === 'string' &&
    source.principal.scopeId.length > 0 &&
    Array.isArray(content) &&
    content.length === 0
  );
}

export function nativePromptOccurrence(session, message, turn) {
  const { source } = message;
  const parentSessionId =
    session.header.origin === 'subagent'
      ? session.header.parentSession
      : undefined;
  if (
    (!isNativeOrdinaryRoot(session.header) && !parentSessionId) ||
    (!isNativeRpcPrompt(source) &&
      !(
        isNativeOrdinaryRoot(session.header) &&
        isNativeContinuationInput(message)
      )) ||
    source.principal?.kind !== 'allrice-d-entry' ||
    typeof source.principal.scopeId !== 'string' ||
    typeof message.id !== 'string' ||
    !Number.isSafeInteger(turn) ||
    turn < 1
  )
    return null;
  const requestId = accountNativePromptRequestId(source);
  if (requestId === undefined) return null;
  return {
    sessionId: session.id,
    ...(parentSessionId && { parentSessionId }),
    scopeId: source.principal.scopeId,
    requestId,
    messageId: message.id,
    turn,
  };
}

// The native schedule source is stamped by the runtime, not a user message.
export function readScheduledMessage(message) {
  if (
    message.source?.kind !== 'schedule' ||
    typeof message.id !== 'string' ||
    !message.id ||
    message.id.length > 256 ||
    message.content?.length !== 1 ||
    message.content[0]?.type !== 'text'
  )
    return null;
  const text = message.content[0].text;
  if (typeof text !== 'string' || text.length > 256_000) return null;
  const lines = text.split('\n');
  const payload = 'reminders_json: ';
  // Host compares this machine framing against its native renderer and receipts.
  if (lines.length !== 3 || !lines[2].startsWith(payload)) return null;
  try {
    const batch = JSON.parse(lines[2].slice(payload.length));
    if (!Array.isArray(batch) || !batch.length) return null;
    const ids = batch.map((row) => row?.schedule_id);
    if (
      ids.some((id) => typeof id !== 'string' || !id || id.length > 256) ||
      new Set(ids).size !== ids.length
    )
      return null;
    return {
      messageId: message.id,
      scheduleIds: ids,
      digest: createHash('sha256').update(text).digest('hex'),
    };
  } catch {
    return null;
  }
}

function collectPrompt(occurrences, occurrence) {
  occurrences.set(JSON.stringify(occurrence), occurrence);
}

// DSH injects slash-selected instructions separately from the admitted
// Inbox input. The skill-history policy checks their revision for replay.
function isNativeSkillInstructions(event) {
  const { source, content } = event.data;
  return (
    event.surfaceOp === 'append' &&
    source?.kind === 'skill-invocation' &&
    source.form === 'instructions' &&
    typeof source.name === 'string' &&
    source.name.length > 0 &&
    content?.length === 1 &&
    content[0].type === 'text' &&
    typeof content[0].text === 'string'
  );
}

/** A native retry can reopen file input from its own contiguous failure chain. */
function continuedTurns(events, cursor, turn, ownFrom, readDirect) {
  const prior = [];
  for (; turn > 0; turn--) {
    while (cursor >= ownFrom && events[cursor]?.type !== 'turn/end') {
      if (events[cursor]?.type === 'turn/start') return;
      cursor--;
    }
    const end = events[cursor--];
    if (end?.data.turn !== turn || end.data.reason.kind !== 'error') return;
    const inputs = [];
    let failure;
    for (; cursor >= ownFrom; cursor--) {
      const event = events[cursor];
      if (event.type === 'turn/start') {
        if (event.data.turn !== turn) return;
        break;
      }
      if (event.type === 'turn/end') return;
      if (failure === undefined) {
        if (event.type === 'assistant/attempt') failure = true;
        if (event.type === 'step/start' || event.type === 'assistant/message')
          failure = false;
      }
      if (event.type !== 'user/message') continue;
      if (
        isNativeRuntimeContext(event.data.source, event) ||
        isNativeScheduleChangeNotice(event.data) ||
        isNativeSkillInstructions(event)
      )
        continue;
      if (
        event.surfaceOp !== 'append' ||
        (!isNativeRpcPrompt(event.data.source) &&
          !isNativeContinuationInput(event.data))
      )
        return;
      inputs.push(event);
    }
    if (cursor < ownFrom || !inputs.length || !failure) return;
    inputs.reverse();
    const [first, ...steers] = inputs;
    if (steers.some(({ data }) => !isNativeRpcPrompt(data.source))) return;
    const occurrences = inputs.map((event) => readDirect(event, turn));
    if (occurrences.some((entry) => !entry)) return;
    if (first.data.source.kind === 'user') {
      if (!first.data.content.length) return;
      prior.push(occurrences);
      return prior.reverse();
    }
    // Empty retry messages carry no file input. Keep a group only if that
    // failed turn also adopted a real steer.
    if (steers.length) prior.push(occurrences);
    cursor--;
  }
}

// The controller's follow window is for display. Read adopted input from the
// live journal at the exact cursor of the authenticated attempt.
export function readPromptOrigins(
  events,
  cursor,
  turn,
  purpose,
  readDelegated = () => null,
  ownFrom = 0,
  readDirect = () => null,
  isTeamRelay = () => false,
  readSubagentEpoch = () => undefined,
) {
  const prompts = new Map();
  if (purpose === 'session-title') {
    const request = events[cursor];
    if (request?.type !== 'session/title-llm-request') return null;
    const messageSeqs = request.data.messageSeqs;
    if (
      !Array.isArray(messageSeqs) ||
      messageSeqs.some(
        (seq) => !Number.isSafeInteger(seq) || seq < ownFrom || seq >= cursor,
      )
    )
      return null;
    let sourceTurn = null;
    for (const seq of messageSeqs) {
      const message = events[seq];
      if (
        message?.type !== 'user/message' ||
        !isNativeRpcPrompt(message.data.source)
      )
        return null;
      const start = events.findLast(
        (event) =>
          event.seq >= ownFrom &&
          event.seq < seq &&
          event.type === 'turn/start',
      );
      const occurrence = readDirect(message, start?.data.turn);
      if (!occurrence) return null;
      collectPrompt(prompts, occurrence);
      sourceTurn ??= occurrence.turn;
    }
    return sourceTurn === null
      ? null
      : {
          turn: sourceTurn,
          prompts: [...prompts.values()],
          delegated: false,
          inherited: [],
        };
  }
  const start = events.findLast(
    (event) =>
      event.seq >= ownFrom &&
      event.seq <= cursor &&
      event.type === 'turn/start' &&
      event.data.turn === turn,
  );
  if (!start) return null;
  const inherited = new Map();
  const scheduled = [];
  let goal;
  let delegated = false;
  let unclassified = false;
  let onlyTeamRelays = true;
  let retry;
  let firstHumanSequence;
  let priorAssistantSequence;
  const subagentEpochs = new Set();
  const relayMessageIds = [];
  for (let seq = start.seq + 1; seq <= cursor; seq++) {
    const event = events[seq];
    if (event.type === 'turn/end' || event.type === 'turn/start') return null;
    // The unprojected journal retains the first successful assistant step
    // even if compaction has replaced it in the current model context.
    if (
      purpose === 'assistant' &&
      firstHumanSequence !== undefined &&
      event.type === 'assistant/message' &&
      event.data.turn === turn &&
      !event.data.interrupted
    )
      priorAssistantSequence ??= event.seq;
    if (event.type !== 'user/message') continue;
    const source = event.data.source;
    if (source?.kind === 'goal') {
      const { goalId, revision, round } = source;
      const messageId = event.data.id;
      if (
        goal ||
        typeof goalId !== 'string' ||
        !goalId ||
        typeof messageId !== 'string' ||
        !messageId ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(round) ||
        round < 1
      )
        return null;
      goal = {
        goalId,
        revision,
        round,
        messageId,
        cursor: event.seq,
        nativeTurn: turn,
        nativeTurnStartSequence: start.seq,
      };
      continue;
    }
    if (goal && source?.kind === 'tool-goal' && source.form === 'notice')
      continue;
    if (source?.kind === 'schedule') {
      if (isNativeScheduleChangeNotice(event.data)) continue;
      const delivery = readScheduledMessage(event.data);
      if (!delivery || scheduled.length === 64) return null;
      scheduled.push(delivery);
      continue;
    }
    if (!nativeOriginInput(source)) {
      unclassified ||=
        !isNativeRuntimeContext(source, event) &&
        !isNativeSkillInstructions(event);
      continue;
    }
    if (isNativeRpcPrompt(source) || source?.kind === 'retry') {
      const occurrence = readDirect(event, turn);
      if (!occurrence) return null;
      if (isNativeContinuationInput(event.data)) retry = occurrence;
      if (isNativeRpcPrompt(source) && !prompts.size)
        firstHumanSequence = event.seq;
      collectPrompt(prompts, occurrence);
      continue;
    }
    const claims = readDelegated(event, turn);
    if (!claims?.length) return null;
    const teamRelay = isTeamRelay(event, turn);
    const subagentEpoch = readSubagentEpoch(event, turn);
    onlyTeamRelays &&= teamRelay;
    subagentEpochs.add(subagentEpoch);
    if (
      (teamRelay || subagentEpoch) &&
      (source.kind === 'agent-message' || source.kind === 'subagent-settled') &&
      typeof event.data.id === 'string'
    )
      relayMessageIds.push(event.data.id);
    if (!prompts.size) delegated = true;
    for (const occurrence of claims) {
      collectPrompt(inherited, occurrence);
      collectPrompt(prompts, occurrence);
    }
  }
  if (scheduled.length && (inherited.size || delegated || unclassified))
    return null;
  if (goal && (prompts.size || scheduled.length || unclassified)) return null;
  const directPrompts = [...prompts.values()];
  const continued =
    purpose === 'assistant' &&
    retry &&
    directPrompts[0] === retry &&
    !inherited.size &&
    !scheduled.length &&
    !unclassified
      ? continuedTurns(events, start.seq - 1, turn - 1, ownFrom, readDirect)
      : undefined;
  return {
    turn,
    prompts: directPrompts,
    delegated,
    inherited: [...inherited.values()],
    ...(priorAssistantSequence !== undefined &&
      !inherited.size && { priorAssistantSequence }),
    ...(continued && { continuedTurns: continued }),
    ...(inherited.size && onlyTeamRelays && { teamRelay: true }),
    ...(subagentEpochs.size === 1 &&
      !subagentEpochs.has(undefined) && {
        subagentGrantEpoch: [...subagentEpochs][0],
      }),
    ...(scheduled.length > 0 && { scheduled }),
    ...(goal && { goal }),
    ...(relayMessageIds.length && { relayMessageIds }),
  };
}

export async function observePromptOrigins(
  scope,
  live,
  cursor,
  turn,
  purpose,
  delegations,
  signal,
  canCompactBeforeStep = () => false,
) {
  if (
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    !(turn === null || Number.isSafeInteger(turn))
  )
    return null;
  const { id, header } = live;
  const root = delegations.root(live);
  if (!root || (!isNativeOrdinaryRoot(header) && purpose === 'session-title'))
    return null;
  const observed = await scope.sessionQuery.observeSession(id, {
    signal,
    projectionMode: 'none',
  });
  try {
    signal.throwIfAborted();
    if (
      observed.source !== 'live' ||
      delegations.root(live) !== root ||
      observed.header.id !== id ||
      observed.cursor < cursor
    )
      return null;
    let origin = readPromptOrigins(
      observed.events,
      cursor,
      turn,
      purpose,
      (event, sourceTurn) =>
        delegations.claimed(live, event.data, sourceTurn)?.prompts,
      observed.inheritedEventCount,
      (event, sourceTurn) =>
        nativePromptOccurrence(live, event.data, sourceTurn),
      (event, sourceTurn) =>
        delegations.isTeamRelay(live, event.data, sourceTurn),
      (event, sourceTurn) =>
        delegations.claimedSubagentEpoch(live, event.data, sourceTurn),
    );
    if (
      purpose === 'compaction' &&
      origin &&
      !origin.prompts.length &&
      !origin.scheduled &&
      !origin.goal &&
      isNativeOrdinaryRoot(header)
    ) {
      // rc.2 can compact in pre-step after the inbox claims a single human
      // prompt or delegated relay and before it writes user/message.
      const bracket = observed.events[cursor];
      const claimed =
        bracket?.type === 'compaction/start' && bracket.data.turn === turn
          ? delegations.pendingCompactionPrompt(live, turn)
          : null;
      const direct = claimed && canCompactBeforeStep(claimed) ? claimed : null;
      const waiting = direct
        ? null
        : delegations.pendingTeamPrompts(live, turn);
      if (direct) {
        const { continuation, ...prompt } = direct;
        origin = { ...origin, prompts: [prompt] };
        if (continuation) {
          const start = observed.events.findLast(
            (event) =>
              event.seq < cursor &&
              event.type === 'turn/start' &&
              event.data.turn === turn,
          );
          const prior =
            start &&
            continuedTurns(
              observed.events,
              start.seq - 1,
              turn - 1,
              observed.inheritedEventCount,
              (event, sourceTurn) =>
                nativePromptOccurrence(live, event.data, sourceTurn),
            );
          if (prior) origin.continuedTurns = prior;
        }
      } else if (waiting?.length)
        origin = {
          ...origin,
          prompts: waiting,
          inherited: waiting,
          delegated: true,
          teamRelay: true,
        };
      else {
        const ordinary = delegations.pendingSubagentPrompts(live, turn);
        if (ordinary)
          origin = {
            ...origin,
            prompts: ordinary.prompts,
            inherited: ordinary.prompts,
            delegated: true,
            subagentGrantEpoch: ordinary.epoch,
          };
      }
    }
    return origin &&
      (origin.scheduled || origin.goal
        ? isNativeOrdinaryRoot(header) &&
          root.id === id &&
          origin.prompts.length <= 64
        : origin.prompts.length > 0 && origin.prompts.length <= 64)
      ? {
          ...origin,
          rootSessionId: root.id,
          delegated: !isNativeOrdinaryRoot(header) || origin.delegated,
          request:
            purpose === 'assistant' && !origin.goal
              ? observeOriginalRequest(observed, cursor, turn, origin)
              : null,
        }
      : null;
  } finally {
    observed[Symbol.dispose]();
  }
}

export async function readSkillInputAdmission(
  scope,
  session,
  request,
  delegations,
  signal,
  canCompactBeforeStep,
) {
  if (
    !session ||
    request.purpose === 'session-title' ||
    delegations.toolTurn(session.id) === 'human'
  )
    return;
  const turn = delegations.turn(session);
  const cursor = session.seq - 1;
  const origin = await observePromptOrigins(
    scope,
    session,
    cursor,
    turn,
    request.purpose ?? 'assistant',
    delegations,
    signal,
    canCompactBeforeStep,
  );
  if (!origin || delegations.turn(session) !== turn) return;
  const inheritedRelay =
    origin.delegated &&
    origin.prompts.length === origin.inherited.length &&
    (origin.teamRelay || !!origin.subagentGrantEpoch);
  // A child can still finish an admitted turn after the parent's principal
  // scope closes. Carry only its exact relay; protected Skill history still
  // requires a current grant, and the Host reauthorizes the model request.
  if (
    !isNativeOrdinaryRoot(session.header) &&
    (session.header.origin !== 'subagent' ||
      !inheritedRelay ||
      !origin.subagentGrantEpoch ||
      session.header.parentSession !== origin.rootSessionId ||
      delegations.root(session)?.id !== origin.rootSessionId)
  )
    return;
  if (!origin.goal && !origin.scheduled && !inheritedRelay) return;
  const ids = new Set([
    ...(origin.goal ? [origin.goal.messageId] : []),
    ...(origin.scheduled ?? []).map(({ messageId }) => messageId),
    ...(inheritedRelay ? (origin.relayMessageIds ?? []) : []),
  ]);
  const inputs = new Map(
    session
      .snapshotEvents()
      .slice(0, cursor + 1)
      .flatMap(({ type, data }) =>
        type === 'user/message' && ids.has(data.id) ? [[data.id, data]] : [],
      ),
  );
  const admitted = new Set();
  for (const message of request.messages) {
    if (message.role !== 'user') continue;
    const input = inputs.get(message.id);
    if (!input) continue;
    if (
      !isDeepStrictEqual(input.source, message.source) ||
      !isDeepStrictEqual(input.content, message.content)
    )
      return;
    admitted.add(message);
  }
  // Native pre-step compaction can precede the user/message event. It has the
  // turn claim but no independent message bytes. Later steps may instead see
  // a checkpoint for a message still proven by the current durable turn.
  if (inputs.size || request.purpose === 'compaction')
    return {
      messages: admitted,
      ids: new Set(inputs.keys()),
      turn: origin.turn,
      independentOfHuman: inheritedRelay || origin.prompts.length === 0,
    };
}

// Version 1 covers ordered, exact text blocks only. No content or tool
// arguments cross the owner carrier. An unsupported block has no proof.

export function adoptedInput(message) {
  const blocks = message.content;
  if (!Array.isArray(blocks) || !blocks.length) return null;
  const files = [];
  const parts = [];
  let textOnly = true;
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(['text', block.text]);
      continue;
    }
    textOnly = false;
    const ref = block.attachment;
    if (
      !ref ||
      typeof ref.attachmentId !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 1
    )
      return null;
    const { attachmentId, name, bytes } = ref;
    if (block.type === 'image') {
      const { mediaType, width, height, originalDimensions } = ref;
      if (
        !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(
          mediaType,
        ) ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width < 1 ||
        height < 1
      )
        return null;
      parts.push([
        'image',
        attachmentId,
        bytes,
        mediaType,
        width,
        height,
        name ?? null,
        originalDimensions?.width ?? null,
        originalDimensions?.height ?? null,
      ]);
      continue;
    }
    if (
      block.type !== 'file' ||
      typeof name !== 'string' ||
      !name ||
      name.length > 255 ||
      [...name].some(
        (character) =>
          character.charCodeAt(0) < 32 ||
          character === '/' ||
          character === '\\',
      )
    )
      return null;
    files.push(ref);
    parts.push(['file', attachmentId, name, bytes]);
  }
  const digest =
    'sha256:' +
    createHash('sha256')
      .update(JSON.stringify(textOnly ? parts.map(([, text]) => text) : parts))
      .digest('hex');
  return {
    digest,
    textOnly,
    files,
    text: textOnly ? parts.map(([, text]) => text) : [],
  };
}

export function observeOriginalRequest(observed, cursor, turn, origin) {
  const { events, inheritedEventCount } = observed;
  const config = events.findLast(
    (event) => event.seq <= cursor && event.type === 'request/header',
  )?.data.header;
  const request = config && {
    provider: config.config.provider,
    model: config.config.model,
    digest:
      'sha256:' +
      createHash('sha256')
        .update(JSON.stringify([config.config, config.adapterDefaults ?? null]))
        .digest('hex'),
  };
  const empty = {
    request: request ?? null,
    human: null,
    memoryWriteText: null,
    ...(Array.isArray(config?.tools) && {
      toolSchemas: config.tools,
    }),
  };
  if (origin.delegated || !origin.prompts.length) return empty;
  const start = events.findLast(
    (event) =>
      event.seq >= inheritedEventCount &&
      event.seq <= cursor &&
      event.type === 'turn/start' &&
      event.data.turn === turn,
  );
  if (!start) return empty;
  const currentTurn = events.slice(start.seq + 1, cursor + 1);
  const occurrences = new Map(
    origin.prompts.map((prompt) => [prompt.messageId, prompt]),
  );
  const inputClaims = [];
  let competingInput = false;
  let unsupportedInput = false;
  let step;
  let cleanMemoryTurn = true;
  let lastScheduleCall = -1;
  for (const event of currentTurn) {
    if (event.type === 'tool/call' && isNativeScheduleMutation(event.data.name))
      lastScheduleCall = event.seq;
    if (event.type === 'step/start') step = event.data.step;
    if (
      event.type === 'user/message' &&
      !isNativeScheduleChangeNotice(event.data) &&
      ((event.data.source?.kind !== 'user' &&
        (event.data.source?.kind === 'compact-checkpoint' ||
          !isNativeRuntimeContext(event.data.source, event))) ||
        event.data.source?.allriceSessionReference ||
        event.data.source?.sensitive ||
        event.data.content?.some(
          (block) =>
            block.type !== 'text' ||
            typeof block.text !== 'string' ||
            block.text.includes('[allrice-file:v1:'),
        ))
    )
      cleanMemoryTurn = false;
    if (event.type !== 'user/message') continue;
    if (
      isNativeRuntimeContext(event.data.source, event) ||
      isNativeScheduleChangeNotice(event.data) ||
      isNativeSkillInstructions(event)
    )
      continue;
    const occurrence = occurrences.get(event.data.id);
    const input = occurrence && adoptedInput(event.data);
    if (
      !occurrence ||
      event.data.source?.kind !== 'user' ||
      event.surfaceOp !== 'append' ||
      !Number.isSafeInteger(step)
    ) {
      competingInput = true;
      continue;
    }
    occurrences.delete(event.data.id);
    if (!input) {
      unsupportedInput = true;
      continue;
    }
    inputClaims.push({
      proof: { occurrence, sequence: event.seq, digest: input.digest },
      step,
      steerTargetMessageId: event.data.source.principal?.steerTargetMessageId,
      ...input,
    });
  }
  if (competingInput || occurrences.size)
    return { ...empty, competingInput: true };
  if (unsupportedInput) return empty;
  const [first] = inputClaims;
  const tail = inputClaims.at(-1);
  const latest = inputClaims.at(-2)?.step === tail?.step ? null : tail;
  const vocationalFiles = latest?.files.length ? latest.files : null;
  return {
    ...empty,
    // If two inputs share the latest step, only the original prompt can
    // identify the tool channel. Neither extra input is the sole write source.
    human: (latest ?? first)?.proof ?? null,
    inputClaims: inputClaims.map(({ proof, step, steerTargetMessageId }) => ({
      proof,
      step,
      steerTargetMessageId,
    })),
    memoryWriteText:
      cleanMemoryTurn &&
      latest?.textOnly &&
      first?.textOnly &&
      latest.proof.sequence > lastScheduleCall
        ? latest.text
        : null,
    vocationalFiles,
    originalHuman: first?.proof ?? null,
    firstMemoryAttempt:
      inputClaims.length === 1 &&
      first.textOnly &&
      !currentTurn.some(
        ({ type }) =>
          type === 'assistant/message' || type === 'assistant/attempt',
      ),
  };
}

// Only provenance is kept here. DSH owns delivery, scheduling, and teardown.
export function observeDelegatedInputs(scope, observedClaim = () => false) {
  const turns = new WeakMap();
  const inboxes = new WeakMap();
  const activations = new Map();
  let antRevision = 0;
  const unconfirmedAntRuns = new Map();
  const antDrainingOwners = new Set();
  const global = { global: true };

  function liveAgent(id) {
    const agent = original(scope.agents.get(id));
    return agent && original(scope.sessions.get(id)) === original(agent.session)
      ? agent
      : null;
  }

  function root(session) {
    const seen = new Set();
    let agent = liveAgent(session.id);
    if (original(agent?.session) !== original(session)) return null;
    while (!isNativeOrdinaryRoot(agent.session.header)) {
      if (seen.has(agent)) return null;
      seen.add(agent);
      const activation = activations.get(agent.id);
      if (
        activation?.child !== agent ||
        liveAgent(activation.parent.id) !== activation.parent
      )
        return null;
      agent = activation.parent;
    }
    return original(agent.session);
  }

  function collect(session, inputs) {
    const owner = root(session);
    if (!owner || !inputs?.length) return null;
    const prompts = new Map();
    const claims = new Map();
    let searchProven = true;
    for (const input of inputs) {
      if (input?.root !== owner) return null;
      for (const prompt of input.prompts) collectPrompt(prompts, prompt);
      if (!input.claims) searchProven = false;
      else for (const claim of input.claims) collectPrompt(claims, claim);
    }
    return {
      root: owner,
      prompts: [...prompts.values()],
      claims: searchProven ? [...claims.values()] : null,
    };
  }

  function currentOrigin(session) {
    return collect(session, turns.get(original(session))?.inputs);
  }

  function claimedRecord(session, message, turn) {
    const state = turns.get(original(session));
    const record = state?.turn === turn && state.claimed.get(message.id);
    const { source } = message;
    return record &&
      !record.teamLifetime?.aborted &&
      record.source.kind === source.kind &&
      record.source.form === source.form &&
      record.source.senderSessionId === source.senderSessionId &&
      record.source.rpcId === source.rpcId &&
      record.origin?.root === root(session)
      ? record
      : null;
  }

  function claimed(session, message, turn) {
    return claimedRecord(session, message, turn)?.origin ?? null;
  }

  function isTeamRelay(session, message, turn) {
    return claimedRecord(session, message, turn)?.teamRelay === true;
  }

  function pendingRelays(session, turn) {
    const state = turns.get(original(session));
    if (
      state?.turn !== turn ||
      state.firstInput !== 'delegated' ||
      state.unprovenClaim ||
      state.inputs.length ||
      state.directClaims.size
    )
      return null;
    const claims = [...state.claimed.values()];
    return claims.length ? claims : null;
  }

  function pendingTeamPrompts(session, turn) {
    const claims = pendingRelays(session, turn);
    if (
      !claims ||
      !claims.every(
        (record) =>
          record.teamRelay &&
          record.teamLifetime &&
          !record.teamLifetime.aborted,
      )
    )
      return null;
    return collect(
      session,
      claims.map(({ origin }) => origin),
    )?.prompts;
  }

  function pendingCompactionPrompt(session, turn) {
    const state = turns.get(original(session));
    return state && state.turn === turn ? (state.preStepPrompt ?? null) : null;
  }

  function isDeferredPreStepCompaction(session, turn) {
    const state = turns.get(original(session));
    if (
      state?.turn !== turn ||
      !state.preStepOpen ||
      state.preStepBlocked ||
      state.inputs.length ||
      state.claimed.size ||
      state.unprovenClaim
    )
      return false;
    if (state.preStepGoal)
      return !state.preStepScheduled.length && !state.directClaims.size;
    return (
      state.preStepScheduled.length > 0 &&
      state.preStepScheduled.length <= 64 &&
      state.directClaims.size <= 64
    );
  }

  function pendingSubagentPrompts(session, turn) {
    const claims = pendingRelays(session, turn);
    const epoch = claims?.[0]?.subagentEpoch;
    if (!epoch || !claims.every((record) => record.subagentEpoch === epoch))
      return null;
    const origin = collect(
      session,
      claims.map(({ origin }) => origin),
    );
    return origin && { epoch, prompts: origin.prompts };
  }

  function rootWake(sessionId) {
    const agent = liveAgent(sessionId);
    if (!agent) return { kind: 'clear' };
    const session = original(agent.session);
    if (root(session) !== session) return { kind: 'unproven' };
    const state = turns.get(session);
    if (!state?.firstInput)
      return { kind: agent.status === 'running' ? 'unproven' : 'clear' };
    if (
      state.firstInput === 'prompt' ||
      state.firstInput === 'retry' ||
      state.firstInput === 'schedule'
    )
      return { kind: 'clear' };
    const origin = collect(
      session,
      [...state.claimed.values()].map(({ origin }) => origin),
    );
    if (!origin || state.unprovenClaim) return { kind: 'unproven' };
    const prompts = new Map();
    for (const prompt of [...origin.prompts, ...state.directClaims.values()])
      collectPrompt(prompts, prompt);
    return prompts.size && prompts.size <= 64
      ? { kind: 'delegated', turn: state.turn, prompts: [...prompts.values()] }
      : { kind: 'unproven' };
  }

  scope.on(
    'subagent/start',
    ({ id, runId, local }) => {
      if (!local) return;
      const child = liveAgent(id);
      const parentId = child?.session.header.parentSession;
      const parent = parentId && liveAgent(parentId);
      if (!hasDirectNativeParent(scope, child, parent)) return;
      try {
        const runtime = scope.get?.('subagents');
        if (!runtime || runtime.rootOf(child) !== runtime.rootOf(parent))
          return;
      } catch {
        return;
      }
      const account = scope.get?.('allriceAccountGuestReady');
      const teamMount = account?.teamMountSignal?.(child);
      const teamMember = Boolean(
        teamMount &&
        !teamMount.aborted &&
        scope.get?.('agentTeams')?.isEnabled(child) &&
        runtimeRoot(child) === parent,
      );
      const subagentEpoch = teamMember
        ? undefined
        : scope.get?.('allriceAccountGuestReady')?.subagentChildEpoch?.(id);
      if (teamMember) antRevision++;
      activations.set(id, {
        runId,
        parent,
        child,
        inputs: [],
        team: teamMember,
        subagentEpoch,
        ...(teamMember && {
          teamLifetime: scope
            .get?.('allriceAccountGuestReady')
            ?.teamMountSignal?.(child),
        }),
      });
    },
    global,
  );
  scope.on(
    'agent/disposed',
    ({ agent: subject }) => {
      const agent = original(subject);
      const activation = activations.get(agent.id);
      if (activation?.child === agent) activation.disposed = true;
      turns.get(original(agent.session))?.stop.abort();
    },
    global,
  );
  scope.on(
    'subagent/end',
    ({ id, runId, local, stopReason, lastAssistantMessage }) => {
      const activation = activations.get(id);
      if (!local || activation?.runId !== runId) return;
      const { notice, parent, child } = activation;
      turns.get(original(child.session))?.stop.abort();
      if (notice && liveAgent(parent.id) === parent) {
        notice.origin = collect(parent.session, activation.inputs);
        notice.teamRelay = activation.team;
        notice.teamLifetime = activation.teamLifetime;
        notice.subagentEpoch = activation.subagentEpoch;
      }
      activations.delete(id);
      if (activation.team) {
        antRevision++;
        // rc.2 also removes the Agent on failed teardown. Its infrastructure
        // failure edge always carries an empty output, so keep that error
        // shape outstanding unless the exact native drain confirmed release.
        activation.confirmedTeamEnd =
          activation.disposed &&
          liveAgent(id) !== child &&
          !(stopReason === 'error' && !lastAssistantMessage?.length);
        if (!activation.confirmedTeamEnd)
          unconfirmedAntRuns.set(runId, parent.id);
      }
    },
    global,
  );
  function runtimeRoot(agent) {
    try {
      return original(scope.get?.('subagents')?.rootOf(agent));
    } catch {
      return undefined;
    }
  }
  function sameNativeTeam(sender, receiver, from, to) {
    const lead = from?.child === sender ? from.parent : sender;
    if (
      (lead !== receiver && (to?.child !== receiver || to.parent !== lead)) ||
      root(sender.session) !== original(lead.session) ||
      root(receiver.session) !== original(lead.session)
    )
      return false;
    const teams = scope.get?.('agentTeams');
    return (
      runtimeRoot(sender) === lead &&
      runtimeRoot(receiver) === lead &&
      teams?.isEnabled(sender) &&
      teams.isEnabled(receiver)
    );
  }

  scope.on(
    'agent/inbox/inserted',
    ({ agent: subject, message }) => {
      const agent = original(subject);
      const session = original(agent.session);
      if (liveAgent(agent.id) !== agent) return;
      const { source } = message;
      const recipient = activations.get(agent.id);
      const record = { source, origin: null, teamRelay: false };
      if (recipient?.child === agent && !recipient.receivedInput) {
        recipient.receivedInput = true;
        if (source?.kind === 'user' && source.rpcId === undefined) {
          record.teamLifetime = recipient.teamLifetime;
          record.subagentEpoch = recipient.subagentEpoch;
          recipient.initial = record;
        }
      }
      if (source?.kind === 'agent-message' && source.form === 'relay') {
        const sender = liveAgent(source.senderSessionId);
        const senderActivation = activations.get(source.senderSessionId);
        if (sender) {
          const account = scope.get?.('allriceAccountGuestReady');
          record.teamRelay =
            sameNativeTeam(sender, agent, senderActivation, recipient) &&
            account?.isAntRelay?.(sender.id, agent.id) === true;
          if (record.teamRelay)
            record.teamLifetime = account.teamMountSignal?.(sender);
          if (
            record.teamRelay ||
            (recipient?.child === agent && recipient.parent === sender) ||
            (senderActivation?.child === sender &&
              senderActivation.parent === agent)
          ) {
            record.origin = currentOrigin(sender.session);
            if (!record.teamRelay)
              record.subagentEpoch =
                senderActivation?.subagentEpoch ?? recipient?.subagentEpoch;
          }
        }
      } else if (
        source?.kind === 'subagent-settled' &&
        source.form === 'notice'
      ) {
        const sender = activations.get(source.senderSessionId);
        if (sender?.disposed && sender.parent === agent && !sender.notice)
          sender.notice = record;
      }
      if (
        record !== recipient?.initial &&
        source?.kind !== 'agent-message' &&
        source?.kind !== 'subagent-settled'
      )
        return;
      let inbox = inboxes.get(session);
      if (!inbox) {
        inbox = new Map();
        inboxes.set(session, inbox);
      }
      inbox.set(message.id, record);
    },
    global,
  );
  scope.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      const session = original(agent.session);
      const inbox = inboxes.get(session);
      const record = inbox?.get(message.id);
      inbox?.delete(message.id);
      const state = turns.get(session);
      if (state?.turn !== turn) return;
      if (record) state.claimed.set(message.id, record);
      if (
        !isNativeOrdinaryRoot(session.header) ||
        isNativeScheduleChangeNotice(message)
      )
        return;
      const direct = nativePromptOccurrence(session, message, turn);
      // An undefined slot has seen no claim. Any competing input closes it.
      state.preStepPrompt =
        state.preStepPrompt === undefined && direct
          ? {
              ...direct,
              ...(isNativeContinuationInput(message) && { continuation: true }),
            }
          : null;
      const schedule = readScheduledMessage(message);
      if (state.preStepOpen) {
        if (message.source?.kind === 'schedule') {
          if (
            schedule &&
            !state.preStepGoal &&
            state.preStepScheduled.length < 64
          )
            state.preStepScheduled.push(schedule);
          else state.preStepBlocked = true;
        } else if (message.source?.kind === 'goal') {
          if (
            state.preStepGoal ||
            state.preStepScheduled.length ||
            state.directClaims.size ||
            state.claimed.size ||
            state.unprovenClaim
          )
            state.preStepBlocked = true;
          else state.preStepGoal = true;
        } else if (direct) {
          if (state.preStepGoal) state.preStepBlocked = true;
        } else if (
          nativeOriginInput(message.source) ||
          !isNativeRuntimeContext(message.source, { data: message })
        ) {
          state.preStepBlocked = true;
        }
      }
      if (message.source?.kind === 'schedule') {
        state.brandMediaBlocked = true;
        state.automatedInput = 'schedule';
      } else if (message.source?.kind === 'goal') {
        state.automatedInput ??= 'goal';
      }
      if (schedule || message.source?.kind === 'goal') {
        if (state.firstInput === undefined) {
          state.firstInput = schedule ? 'schedule' : 'goal';
          state.automationInputId = message.id;
        }
      } else if (nativeOriginInput(message.source)) {
        state.firstInput ??=
          direct === null
            ? 'delegated'
            : message.source.kind === 'retry'
              ? 'retry'
              : 'prompt';
        if (direct) collectPrompt(state.directClaims, direct);
        else {
          state.brandMediaBlocked = true;
          if (!record) state.unprovenClaim = true;
        }
      }
    },
    global,
  );
  scope.on(
    'agent/inbox/discarded',
    ({ agent, message }) => {
      inboxes.get(original(agent.session))?.delete(message.id);
    },
    global,
  );
  scope.on(
    'session/event',
    (subject, event) => {
      const session = original(subject);
      const agent = liveAgent(session.id);
      if (original(agent?.session) !== session) return;
      if (event.type === 'turn/start') {
        turns.get(session)?.stop.abort();
        turns.set(session, {
          turn: event.data.turn,
          stop: new globalThis.AbortController(),
          claimed: new Map(),
          inputs: [],
          directClaims: new Map(),
          preStepOpen: true,
          preStepScheduled: [],
          preStepGoal: false,
          preStepBlocked: false,
        });
        return;
      }
      const state = turns.get(session);
      if (!state) return;
      if (event.type === 'step/start' && event.data.turn === state.turn) {
        state.preStepPrompt = null;
        state.preStepOpen = false;
      }
      if (event.type === 'turn/end') {
        if (event.data.turn === state.turn) {
          state.stop.abort();
          turns.delete(session);
        }
        return;
      }
      if (event.type === 'subagent/catalog') {
        // rc.2 appends its v0 catalog edge synchronously after accepting the
        // first child inbox message. A later, untagged input has no such edge.
        const { childId, childCreatedAt, mode, version } = event.data;
        const activation = activations.get(childId);
        if (
          version === 0 &&
          mode === 'continuable' &&
          activation?.parent === agent &&
          activation.child.session.header.createdAt === childCreatedAt &&
          liveAgent(childId) === activation.child &&
          activation.initial
        ) {
          activation.initial.origin = currentOrigin(session);
          activation.initial = undefined;
        }
        return;
      }
      if (
        event.type !== 'user/message' ||
        !nativeOriginInput(event.data.source)
      )
        return;
      const direct = nativePromptOccurrence(session, event.data, state.turn);
      const origin = direct
        ? {
            root: root(session),
            prompts: [direct],
            claims:
              event.data.source.kind !== 'retry' &&
              isNativeOrdinaryRoot(session.header) &&
              observedClaim(session, event.data, state.turn)
                ? [direct]
                : null,
          }
        : claimed(session, event.data, state.turn);
      state.inputs.push(origin);
      const activation = activations.get(agent.id);
      if (activation?.child === agent) activation.inputs.push(origin);
    },
    global,
  );
  function searchOrigin(sessionId) {
    const agent = liveAgent(sessionId);
    if (!agent || agent.status !== 'running') return null;
    const session = original(agent.session);
    const state = turns.get(session);
    const origin = currentOrigin(session);
    if (!state || !origin?.claims?.length || origin.claims.length > 64)
      return null;
    return {
      signal: state.stop.signal,
      proof: {
        rootSessionId: origin.root.id,
        claims: origin.claims,
        turn: state.turn,
        cursor: origin.root.seq - 1,
      },
    };
  }

  function directOrigin(id, allowContinuation = false) {
    const agent = liveAgent(id);
    if (!agent || agent.status !== 'running') return null;
    const session = original(agent.session);
    const state = turns.get(session);
    const origin = currentOrigin(session);
    const [prompt] = origin?.prompts ?? [];
    const cursor = origin ? origin.root.seq - 1 : -1;
    if (
      !state ||
      (state.firstInput !== 'prompt' &&
        (!allowContinuation || state.firstInput !== 'retry')) ||
      !origin ||
      origin.prompts.length < 1 ||
      origin.prompts.length > 16 ||
      !prompt ||
      origin.prompts.some(
        (member) =>
          member.sessionId !== origin.root.id ||
          member.parentSessionId !== undefined,
      ) ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0
    )
      return null;
    return {
      signal: state.stop.signal,
      rootSessionId: origin.root.id,
      requestId: prompt.requestId,
      messageId: prompt.messageId,
      cursor,
    };
  }
  function antOrigin(id) {
    return directOrigin(id);
  }
  function brandMediaOrigin(id, phase) {
    const agent = liveAgent(id);
    if (!agent || agent.status !== 'running') return null;
    const session = original(agent.session);
    const state = turns.get(session);
    if (!state || !isNativeOrdinaryRoot(session.header)) return null;
    const continuationMaterial =
      phase === 'material-dispatch' &&
      state.firstInput === 'retry' &&
      !state.automatedInput &&
      !state.unprovenClaim &&
      state.directClaims.size > 0;
    if (
      !continuationMaterial &&
      (state.firstInput !== 'prompt' ||
        state.brandMediaBlocked ||
        state.directClaims.size !== 1)
    )
      return null;
    // rc.2 claims the inbox before prompt assembly. The durable message and
    // cursor become available only after assembly, before model dispatch.
    return phase === 'assembly'
      ? state.stop.signal
      : directOrigin(id, phase === 'material-dispatch');
  }
  function personalMemoryInput(id) {
    const agent = liveAgent(id);
    if (!agent || agent.status !== 'running') return;
    const session = original(agent.session);
    const state = turns.get(session);
    if (
      !isNativeOrdinaryRoot(session.header) ||
      state?.firstInput !== 'prompt' ||
      state.automatedInput
    )
      return;
    // The first committed prompt identifies the memory context across steers.
    // BrandMedia access still requires its own single-claim origin.
    return state.inputs[0]?.prompts[0]?.messageId;
  }
  function toolTurn(id) {
    const agent = liveAgent(id);
    const state = agent && turns.get(original(agent.session));
    if (state?.automatedInput === 'schedule' && state.directClaims.size)
      return 'mixed';
    if (
      state?.firstInput === 'retry' &&
      !state.automatedInput &&
      !state.unprovenClaim &&
      state.directClaims.size > 0
    )
      return 'continuation';
    return (
      state?.automatedInput ??
      (state?.firstInput === 'prompt' ? 'human' : 'other')
    );
  }
  function antChildren(lead) {
    return [...activations.values()]
      .filter(({ team, parent }) => team && parent.id === lead)
      .map(({ child }) => child.id);
  }

  async function drainAntChildren(lead, drain) {
    if (antDrainingOwners.has(lead)) throw Error('ANT_COLLAB_JOIN_UNCONFIRMED');
    const exact = [...activations.values()].filter(
      ({ team, parent }) => team && parent.id === lead,
    );
    if (!exact.length) return;
    antDrainingOwners.add(lead);
    antRevision++;
    try {
      await drain(exact.map(({ child }) => child.id));
      for (const activation of exact) {
        if (
          activation.disposed &&
          activations.get(activation.child.id) !== activation &&
          liveAgent(activation.child.id) !== activation.child
        )
          unconfirmedAntRuns.delete(activation.runId);
      }
    } catch (error) {
      for (const activation of exact) {
        // A multi-child drain can fail while a different child is confirmed.
        if (!activation.confirmedTeamEnd)
          unconfirmedAntRuns.set(activation.runId, lead);
      }
      throw error;
    } finally {
      antDrainingOwners.delete(lead);
      antRevision++;
    }
  }

  function antBusy(lead) {
    if (
      lead === undefined
        ? antDrainingOwners.size > 0 || unconfirmedAntRuns.size > 0
        : antDrainingOwners.has(lead) ||
          [...unconfirmedAntRuns.values()].includes(lead)
    )
      return { busy: true, revision: antRevision };
    for (const activation of activations.values()) {
      if (
        activation.team &&
        (lead === undefined || activation.parent.id === lead)
      )
        return { busy: true, revision: antRevision };
    }
    return { busy: false, revision: antRevision };
  }

  return {
    root,
    claimed,
    isTeamRelay,
    pendingCompactionPrompt,
    isDeferredPreStepCompaction,
    pendingTeamPrompts,
    pendingSubagentPrompts,
    claimedSubagentEpoch: (session, message, turn) =>
      claimedRecord(session, message, turn)?.subagentEpoch,
    turn: (session) => turns.get(original(session))?.turn ?? null,
    isTeamChild: (id) => activations.get(id)?.team === true,
    rootWake,
    searchOrigin,
    antOrigin,
    brandMediaOrigin,
    personalMemoryInput,
    toolTurn,
    automationInput(id) {
      const agent = liveAgent(id);
      return agent && turns.get(original(agent.session))?.automationInputId;
    },
    antBusy,
    antChildren,
    drainAntChildren,
  };
}
