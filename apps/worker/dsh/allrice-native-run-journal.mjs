import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { stdout } from 'node:process';
import { pathToFileURL } from 'node:url';

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

// A native advisory can precede a subsequent model attempt, but never supplies
// the admitted schedule, Goal or human occurrence for that attempt.
export function isNativeRuntimeContext(source, event) {
  return (
    source?.kind === 'runtime-context' ||
    source?.kind === 'time-context' ||
    (source?.kind === 'model-selection' &&
      source.form === 'notice' &&
      typeof source.summary === 'string') ||
    (source?.kind === 'skill-catalog' &&
      source.form === 'catalog' &&
      Array.isArray(source.entries) &&
      source.entries.every(
        (entry) =>
          typeof entry?.name === 'string' &&
          typeof entry.description === 'string',
      )) ||
    (source?.kind === 'repeat-tool-reminder' &&
      source.form === 'notice' &&
      typeof source.summary === 'string') ||
    (source?.kind === 'compact-checkpoint' &&
      typeof source.compactionId === 'string' &&
      source.compactionId.length > 0 &&
      event?.surfaceOp?.op === 'replace' &&
      Array.isArray(event.sourceEventSeqs) &&
      event.sourceEventSeqs.length > 2 &&
      event.sourceEventSeqs.every((seq) => Number.isSafeInteger(seq)))
  );
}

function isPrompt(event, requestId) {
  if (event.type !== 'user/message') return false;
  const source = record(record(event.data).source);
  return source.kind === 'user' && source.rpcId === requestId;
}

function isWakeMessage(event, sessionId) {
  if (event.type !== 'user/message') return false;
  const source = record(record(event.data).source);
  if (
    typeof source.senderSessionId !== 'string' ||
    !source.senderSessionId ||
    source.senderSessionId === sessionId
  )
    return false;
  return (
    (source.kind === 'agent-message' && source.form === 'relay') ||
    (source.kind === 'subagent-settled' &&
      source.form === 'notice' &&
      typeof source.summary === 'string')
  );
}

function terminalReason(event) {
  const kind = record(record(event.data).reason).kind;
  switch (kind) {
    case 'completed':
    case 'aborted':
    case 'interrupted':
    case 'blocked':
    case 'error':
    case 'max-tokens':
      return kind;
    default:
      return null;
  }
}

function turnEnd(sessionId, event, turn) {
  const reason = terminalReason(event);
  const time = new Date(event.time);
  if (
    record(event.data).turn !== turn ||
    !reason ||
    !Number.isSafeInteger(event.time) ||
    event.time < 0 ||
    !Number.isFinite(+time)
  )
    return null;
  return {
    sessionId,
    sequence: event.seq,
    turn,
    reason,
    occurredAt: time.toISOString(),
  };
}

function hasPreStepPrompt(events, ownFrom, startSequence, cursor, requestId) {
  // rc.2 persists the inbox splice that claims a prompt before pre-step. A
  // cancellation during compaction can end the turn before user/message.
  const inbox = { 'next-turn': [], 'next-step': [] };
  const firstInsertion = new Map();
  let claimant;
  let newInputFrom = ownFrom;
  // The rc.2 projection keeps inherited and restored pending rows. Replay
  // their positions without using them as current dispatch evidence.
  for (let sequence = 0; sequence < cursor; sequence++) {
    const event = events[sequence];
    if (event?.seq !== sequence) return false;
    if (event.type === 'session/end-seed') {
      newInputFrom = Math.max(newInputFrom, sequence + 1);
      continue;
    }
    const inTurn = sequence > startSequence;
    if (inTurn && ['step/start', 'user/message'].includes(event.type))
      return false;
    if (event.type !== 'agent/inbox/spliced') continue;
    const {
      target,
      start,
      removedCount = 0,
      inserted,
      outcome,
    } = record(event.data);
    if (target !== 'next-turn' && target !== 'next-step') return false;
    const pending = inbox[target];
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(removedCount) ||
      removedCount < 0 ||
      start + removedCount > pending.length ||
      !Array.isArray(inserted) ||
      (outcome !== undefined && outcome !== 'canceled')
    )
      return false;
    const removed = pending.splice(start, removedCount, ...inserted);
    for (const message of inserted) {
      const { id } = record(message);
      // A replacement, steer or recovery move preserves the native id.
      if (typeof id === 'string' && !firstInsertion.has(id))
        firstInsertion.set(id, sequence);
    }
    if (!inTurn || !removed.length || outcome === 'canceled') continue;
    if (claimant || start !== 0 || inserted.length || removed.length !== 1)
      return false;
    [claimant] = removed;
    if (!claimant) return false;
  }
  const message = record(claimant);
  const source = record(message.source);
  const principal = record(source.principal);
  return (
    typeof message.id === 'string' &&
    firstInsertion.get(message.id) >= newInputFrom &&
    source.kind === 'user' &&
    source.rpcId === requestId &&
    principal.kind === 'allrice-d-entry' &&
    typeof principal.scopeId === 'string' &&
    principal.scopeId.length === 36
  );
}

/** Project only a contiguous physical journal returned by native
 * sessionPersistence. session-query can synthesize a cold interrupted tail. */
export function isNativeForkHeader(header) {
  return (
    header.origin === undefined &&
    header.isSeeded === true &&
    typeof header.parentSession === 'string' &&
    header.parentSession.length > 0 &&
    header.parentSession !== header.id
  );
}

export function findDEntryNativeRunTerminal(
  {
    sessionId,
    nativeRequestId,
    cursor: index,
    turn: expectedTurn,
    purpose,
    delegated = false,
    parentSessionId = null,
    forkedFromNativeSessionId,
    scheduledMessageIds,
    goal,
    nativeAttemptId,
  },
  { header, events, inheritedEventCount },
  witnessedStartSequence,
) {
  const cursor = events[index];
  const child = parentSessionId !== null;
  const matchingHeader = child
    ? forkedFromNativeSessionId === undefined &&
      delegated &&
      header.origin === 'subagent' &&
      header.parentSession === parentSessionId
    : forkedFromNativeSessionId !== undefined
      ? isNativeForkHeader(header) &&
        header.parentSession === forkedFromNativeSessionId &&
        inheritedEventCount > 0
      : !header.isSeeded &&
        header.parentSession === undefined &&
        header.origin === undefined &&
        inheritedEventCount === 0;
  if (
    sessionId !== header.id ||
    !matchingHeader ||
    !Number.isSafeInteger(inheritedEventCount) ||
    inheritedEventCount < 0 ||
    (!header.isSeeded && inheritedEventCount !== 0) ||
    index < inheritedEventCount ||
    cursor?.seq !== index ||
    (goal !== undefined &&
      (!goal ||
        child ||
        delegated ||
        scheduledMessageIds !== undefined ||
        !['assistant', 'compaction'].includes(purpose) ||
        goal?.messageId !== nativeRequestId ||
        goal.nativeTurn !== expectedTurn ||
        !Number.isSafeInteger(goal.cursor) ||
        goal.cursor > index ||
        !Number.isSafeInteger(goal.nativeTurnStartSequence) ||
        goal.nativeTurnStartSequence < inheritedEventCount ||
        goal.nativeTurnStartSequence >= goal.cursor))
  )
    return null;

  let anchor = cursor.seq;
  if (purpose === 'session-title') {
    if (delegated || cursor.type !== 'session/title-llm-request') return null;
    const seqs = record(cursor.data).messageSeqs;
    if (!Array.isArray(seqs)) return null;
    const matching = new Set();
    for (const seq of seqs) {
      if (
        !Number.isSafeInteger(seq) ||
        seq < inheritedEventCount ||
        seq >= cursor.seq
      )
        return null;
      const message = events[seq];
      if (message?.seq !== seq) return null;
      if (isPrompt(message, nativeRequestId)) matching.add(seq);
    }
    if (matching.size !== 1) return null;
    anchor = [...matching][0];
  } else {
    if (expectedTurn === null) return null;
    if (purpose === 'compaction') {
      const data = record(cursor.data);
      if (
        cursor.type !== 'compaction/start' ||
        typeof data.compactionId !== 'string' ||
        !data.compactionId ||
        (goal && data.compactionId !== nativeAttemptId) ||
        data.turn !== expectedTurn
      )
        return null;
    }
  }

  let start;
  const scheduled = scheduledMessageIds && new Set(scheduledMessageIds);
  // Child scope was established at admission. Its header and own bracket
  // pin that fact. A root wake also needs an actual adopted native message.
  let hasInput = child;
  for (let seq = anchor; seq >= inheritedEventCount; --seq) {
    const event = events[seq];
    if (
      event?.seq !== seq ||
      event.type === 'turn/end' ||
      event.type === 'session/end-seed'
    )
      return null;
    if (event.type === 'turn/start') {
      start = event;
      break;
    }
    if (goal && event.type === 'user/message') {
      const message = record(event.data);
      const source = record(message.source);
      if (seq === goal.cursor) {
        if (
          message.id !== goal.messageId ||
          source.kind !== 'goal' ||
          source.goalId !== goal.goalId ||
          source.revision !== goal.revision ||
          source.round !== goal.round
        )
          return null;
        hasInput = true;
      } else if (
        !isNativeRuntimeContext(source, event) &&
        !(
          seq > goal.cursor &&
          source.kind === 'tool-goal' &&
          source.form === 'notice'
        )
      )
        return null;
    } else if (scheduled && event.type === 'user/message') {
      const message = record(event.data);
      const source = record(message.source);
      if (isNativeRuntimeContext(source, event)) continue;
      if (source.kind !== 'schedule' || !scheduled.delete(message.id))
        return null;
    } else if (!goal && !scheduled && !hasInput)
      hasInput = delegated
        ? isWakeMessage(event, sessionId)
        : isPrompt(event, nativeRequestId);
  }
  const turn = record(start?.data).turn;
  if (
    typeof turn !== 'number' ||
    !Number.isSafeInteger(turn) ||
    turn < 1 ||
    (expectedTurn !== null && turn !== expectedTurn) ||
    (goal && start.seq !== goal.nativeTurnStartSequence) ||
    (witnessedStartSequence !== undefined &&
      start.seq !== witnessedStartSequence)
  )
    return null;
  if (scheduled) {
    if (scheduled.size !== 0) return null;
  } else if (
    !hasInput &&
    !(
      purpose === 'compaction' &&
      !child &&
      !delegated &&
      !goal &&
      hasPreStepPrompt(
        events,
        inheritedEventCount,
        start.seq,
        anchor,
        nativeRequestId,
      )
    )
  )
    return null;

  for (let sequence = anchor + 1; sequence < events.length; ++sequence) {
    const event = events[sequence];
    if (
      event?.seq !== sequence ||
      event.type === 'turn/start' ||
      event.type === 'session/end-seed'
    )
      return null;
    if (event.type !== 'turn/end') continue;
    return turnEnd(header.id, event, turn);
  }
  return null;
}

export async function readPersistedRunTerminal(
  persistence,
  selection,
  active,
  witnessedStartSequence,
) {
  const {
    sessionId,
    nativeRequestId,
    cursor,
    turn,
    delegated = false,
    parentSessionId = null,
    forkedFromNativeSessionId,
    scheduledMessageIds,
  } = selection;
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > 256 ||
    typeof nativeRequestId !== 'string' ||
    nativeRequestId.length === 0 ||
    nativeRequestId.length > 256 ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    !(turn === null || Number.isSafeInteger(turn)) ||
    typeof delegated !== 'boolean' ||
    (scheduledMessageIds !== undefined &&
      (delegated ||
        parentSessionId !== null ||
        !['assistant', 'compaction'].includes(selection.purpose) ||
        !Array.isArray(scheduledMessageIds) ||
        scheduledMessageIds.length === 0 ||
        scheduledMessageIds.length > 64 ||
        scheduledMessageIds[0] !== nativeRequestId ||
        new Set(scheduledMessageIds).size !== scheduledMessageIds.length ||
        scheduledMessageIds.some(
          (id) => typeof id !== 'string' || !id || id.length > 256,
        ))) ||
    (forkedFromNativeSessionId !== undefined &&
      (parentSessionId !== null ||
        typeof forkedFromNativeSessionId !== 'string' ||
        !forkedFromNativeSessionId.length ||
        forkedFromNativeSessionId.length > 256 ||
        forkedFromNativeSessionId === sessionId)) ||
    (parentSessionId !== null &&
      (!delegated ||
        typeof parentSessionId !== 'string' ||
        parentSessionId.length === 0 ||
        parentSessionId.length > 256 ||
        parentSessionId === sessionId))
  )
    return null;
  active.throwIfAborted();
  if (!persistence) return null;
  // The backend reads the physical prefix. The query/follow service can add
  // a generated interrupted closer when it displays a cold orphaned turn.
  const stored = await persistence.stat(sessionId, { signal: active });
  if (
    !stored ||
    stored.header.id !== sessionId ||
    stored.formatStatus !== 'current'
  )
    return null;
  const handle = await persistence.open(sessionId, 'read', { signal: active });
  try {
    if (handle.access !== 'read') return null;
    const { events } = await handle.read(0, undefined, { signal: active });
    const after = await persistence.stat(sessionId, { signal: active });
    active.throwIfAborted();
    if (after?.revision !== stored.revision || after.formatStatus !== 'current')
      return null;
    return findDEntryNativeRunTerminal(
      selection,
      {
        header: handle.header,
        events,
        inheritedEventCount: handle.inheritedEventCount,
      },
      witnessedStartSequence,
    );
  } finally {
    await handle.close();
  }
}

/** One observer per managed native owner. Only attached SessionStore events
 * reach observe. Disposal may retain a completed receipt. Reactivation keeps
 * the turn watermark and may attest only a later turn of the new Session. */
export function createNativeRunTerminalAttestations(flushLive) {
  const sessions = new Map();
  const receipts = new Map();
  function matches(state, current) {
    return (
      !!state &&
      (state.detached
        ? !current
        : !!current && state.session.deref() === current)
    );
  }
  function entered(session, turn = 0) {
    return {
      session: new WeakRef(session),
      parentSessionId: session.header.parentSession ?? null,
      createdAt: session.header.createdAt,
      origin: session.header.origin,
      seeded: session.header.isSeeded,
      detached: false,
      turn,
      start: null,
    };
  }
  return {
    hasCurrent({ sessionId, turn }, current) {
      const state = sessions.get(sessionId);
      const receipt = receipts.get(JSON.stringify([sessionId, turn]));
      return matches(state, current) && receipt?.state === state;
    },
    attach(session) {
      const state = sessions.get(session.id);
      if (!state) return;
      if (state.detached) {
        const sameHeader =
          state.parentSessionId === (session.header.parentSession ?? null) &&
          state.createdAt === session.header.createdAt &&
          state.origin === session.header.origin &&
          state.seeded === session.header.isSeeded;
        sessions.set(
          session.id,
          sameHeader ? entered(session, state.turn) : null,
        );
      } else if (state.session.deref() !== session)
        sessions.set(session.id, null);
    },
    detach(session) {
      const state = sessions.get(session.id);
      if (state?.session.deref() === session) state.detached = true;
    },
    observe(session, event) {
      const { id } = session;
      let state = sessions.get(id);
      if (state === null) return;
      if (state && (state.detached || state.session.deref() !== session)) {
        // A restored session can reuse its id and old turn numbers. Keep
        // this denial for the life of the owner, even after receipt eviction.
        sessions.set(id, null);
        return;
      }
      const { type, seq } = event;
      const turn = record(event.data).turn;
      if (
        !Number.isSafeInteger(turn) ||
        turn < 1 ||
        !Number.isSafeInteger(seq) ||
        seq < 0
      )
        return;
      if (type === 'turn/start') {
        if (!state) {
          if (sessions.size >= 1024) return;
          state = entered(session);
          sessions.set(id, state);
        }
        if (state.start !== null || turn <= state.turn) {
          sessions.set(id, null);
          return;
        }
        state.turn = turn;
        state.start = seq;
        return;
      }
      if (type !== 'turn/end' || !state || state.start === null) return;
      const start = state.start;
      state.start = null;
      const end = turnEnd(id, event, state.turn);
      // Native cold recovery can persist an interrupted closer before it
      // attaches the Session. Fork closers are excluded by turnEnd as well.
      if (!end || end.reason === 'interrupted' || end.sequence <= start) return;
      receipts.set(JSON.stringify([id, turn]), { state, start, end });
      if (receipts.size > 2048) receipts.delete(receipts.keys().next().value);
    },
    async read(currentSession, persistence, selection, active) {
      const {
        sessionId,
        turn,
        cursor,
        purpose,
        parentSessionId,
        forkedFromNativeSessionId,
      } = selection;
      const state = sessions.get(sessionId);
      if (
        !state ||
        state.parentSessionId !==
          (parentSessionId ?? forkedFromNativeSessionId ?? null) ||
        !Number.isSafeInteger(turn) ||
        turn < 1 ||
        (purpose !== 'assistant' && purpose !== 'compaction')
      )
        return null;
      const sameSession = () => {
        return (
          sessions.get(sessionId) === state && matches(state, currentSession())
        );
      };
      if (!sameSession()) return null;
      const receipt = receipts.get(JSON.stringify([sessionId, turn]));
      if (
        receipt?.state !== state ||
        cursor <= receipt.start ||
        cursor >= receipt.end.sequence
      )
        return null;
      const read = () =>
        readPersistedRunTerminal(persistence, selection, active, receipt.start);
      let stored = await read();
      active.throwIfAborted();
      if (!stored && flushLive && sameSession()) {
        const live = currentSession();
        // The Session event can precede the persistence backend's batch.
        // Drain the already-observed Session through DSH's own barrier.
        if (live && (await flushLive(live))) {
          active.throwIfAborted();
          if (!sameSession()) return null;
          stored = await read();
        }
      }
      active.throwIfAborted();
      const { end } = receipt;
      return sameSession() &&
        stored?.sessionId === end.sessionId &&
        stored.turn === end.turn &&
        stored.sequence === end.sequence &&
        stored.reason === end.reason &&
        stored.occurredAt === end.occurredAt
        ? stored
        : null;
    },
  };
}

async function loadRetainedRunBackend(cli, readonlyRoot) {
  const sealed = await realpath(readonlyRoot);
  const cliLocation = await realpath(cli);
  if (sealed !== readonlyRoot || !cliLocation.startsWith(sealed + '/'))
    throw Error('UNVERIFIED_DSH_READER');
  const cliRequire = createRequire(cliLocation);
  const resolveSealed = async (requireFrom, id) => {
    const location = await realpath(requireFrom.resolve(id));
    if (!location.startsWith(sealed + '/'))
      throw Error('UNVERIFIED_DSH_READER');
    return location;
  };
  // The retained probe also runs as inline ESM. Its generation comes from
  // the DSH release already verified and mounted by the Host.
  const baseManifest = await resolveSealed(
    cliRequire,
    '@deepseek-ai/dsh-base/package.json',
  );
  const { version } = JSON.parse(await readFile(baseManifest, 'utf8'));
  const base = createRequire(baseManifest);
  const backendId = '@deepseek-ai/dsh-session-persistence-jsonl';
  const metadata = JSON.parse(
    await readFile(
      await resolveSealed(base, backendId + '/package.json'),
      'utf8',
    ),
  );
  if (
    typeof version !== 'string' ||
    !version ||
    metadata.name !== backendId ||
    metadata.version !== version
  )
    throw Error('UNVERIFIED_DSH_READER');
  const backendLocation = await resolveSealed(base, backendId);
  const cordisLocation = await resolveSealed(
    createRequire(backendLocation),
    '@deepseek-ai/cordis',
  );
  // Keep these public specifiers visible to the native artifact scanner.
  // Only this probe's imports use the entries verified on the Guest mount.
  const entries = new Map([
    ['@deepseek-ai/cordis', pathToFileURL(cordisLocation).href],
    [backendId, pathToFileURL(backendLocation).href],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const url =
        context.parentURL === import.meta.url && entries.get(specifier);
      return url
        ? { url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  try {
    const { Context } = await import('@deepseek-ai/cordis');
    const backend = await import('@deepseek-ai/dsh-session-persistence-jsonl');
    return { Context, backend };
  } finally {
    hooks.deregister();
  }
}

// Executed only by the Host's fixed managed read probe on an already running
// retained VM. The CLI is on its verified read-only release mount.
export async function printRetainedRunTerminal([
  cli,
  readonlyRoot,
  employee,
  encoded,
]) {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      employee,
    )
  )
    throw Error('INVALID_JOURNAL_SCOPE');
  const root = `/work/.allrice/employees/${employee}/dsh/sessions`;
  const knownDirectory = await lstat(root).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  });
  if (!knownDirectory?.isDirectory() || (await realpath(root)) !== root) {
    stdout.write('null');
    return;
  }

  const { Context, backend } = await loadRetainedRunBackend(cli, readonlyRoot);
  const ctx = new Context();
  let end;
  try {
    // Same public backend and defaults as dsh-base's dshHomePath('sessions').
    await ctx.plugin(backend.default ?? backend, { root }).await();
    end = await readPersistedRunTerminal(
      ctx.get('sessionPersistence'),
      JSON.parse(encoded),
      globalThis.AbortSignal.timeout(8000),
    );
    if ((await realpath(root)) !== root) throw Error('JOURNAL_SCOPE_CHANGED');
  } finally {
    await ctx.fiber.dispose();
  }
  stdout.write(JSON.stringify(end));
}
