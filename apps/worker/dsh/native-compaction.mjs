import { original } from './native-object-identity.mjs';
import { observePromptOrigins } from './native-input-origin.mjs';
import { isDeepStrictEqual } from 'node:util';

const DEFERRED_AUTOMATION_COMPACTION_CODE =
  'ALLRICE_DEFERRED_AUTOMATION_COMPACTION';

function extractPreTurnCompactionRange(session, messages) {
  const surfaceNodes = session.surface?.nodes;
  if (!Array.isArray(surfaceNodes) || !surfaceNodes.length) return null;
  const firstEvent = session.eventAt(surfaceNodes[0]);
  const hasSystemHead = firstEvent?.type === 'system/message';
  const firstIdx = hasSystemHead ? 1 : 0;
  if (firstIdx >= surfaceNodes.length) return null;
  const start = surfaceNodes[firstIdx];
  const systemMessage = hasSystemHead
    ? session.deriveEventMessage(firstEvent)
    : null;
  const regionStart = systemMessage !== null ? 1 : 0;
  const regionMessages = Array.isArray(messages)
    ? messages.slice(regionStart, -1)
    : [];
  if (!regionMessages.length) return null;
  // Surface replacements (prior compact-checkpoint or tool-result-pruner) can
  // make visible seqs non-monotonic; match strictly by surface position index.
  let matched = 0;
  for (let index = firstIdx; index < surfaceNodes.length; index += 1) {
    const seq = surfaceNodes[index];
    const derived = session.deriveEventMessage(session.eventAt(seq));
    if (derived === null) continue;
    if (!isDeepStrictEqual(derived, regionMessages[matched])) return null;
    matched += 1;
    if (matched === regionMessages.length) {
      return {
        start,
        end: seq,
        shadowedSeqs: surfaceNodes.slice(firstIdx, index + 1),
      };
    }
  }
  return null;
}

function resolveDeferredCompactionSpan(session, pending, turn) {
  const surfaceNodes = session.surface?.nodes ?? [];
  const expected = pending.shadowedSeqs;
  if (!expected?.length || surfaceNodes.length < expected.length) return null;
  const firstEvent = session.eventAt(surfaceNodes[0]);
  const startIdx = firstEvent?.type === 'system/message' ? 1 : 0;
  const endIdx = startIdx + expected.length - 1;
  if (endIdx >= surfaceNodes.length) return null;
  for (let offset = 0; offset < expected.length; offset += 1) {
    const actualSeq = surfaceNodes[startIdx + offset];
    const oldSeq = expected[offset];
    if (actualSeq === oldSeq) continue;
    // Under systemPromptUpdate: 'in-history', dsh-agent-loop step() clears
    // prior in-history system/message nodes in place when startsSeries is true.
    const replaced = session.eventAt(actualSeq);
    if (
      replaced?.type !== 'system/message' ||
      replaced.data?.turn !== turn ||
      replaced.surfaceOp?.op !== 'replace' ||
      replaced.surfaceOp.startSeq !== oldSeq ||
      replaced.surfaceOp.endSeq !== oldSeq ||
      replaced.sourceEventSeqs?.length !== 1 ||
      replaced.sourceEventSeqs[0] !== oldSeq
    )
      return null;
  }
  return { start: surfaceNodes[startIdx], end: surfaceNodes[endIdx] };
}

/** Defer pre-step pressure compaction for Goal and Schedule (including mixed
 * human+schedule) turns until after DSH appends the durable turn user/message,
 * then execute compaction via DSH's public agent/request-error retry loop so
 * request/header startsSeries, markAgentLoopRequest, assistant cursor ordering,
 * A4/A5 terminal convergence, and current-turn input retention stay intact. */
export function installDeferredAutomationCompaction(
  scope,
  delegations,
  compactionOpenings,
  lifetime,
  canCompactBeforeStep = () => false,
) {
  const deferred = new WeakMap();
  const activeAssistantTurn = new WeakMap();
  const stopAssistantStream = scope.on(
    'agent/assistant-stream',
    ({ agent, frame }) => {
      const session = original(agent.session);
      if (frame.type === 'start') activeAssistantTurn.set(session, frame.turn);
      else if (frame.type === 'end') activeAssistantTurn.delete(session);
    },
    { global: true },
  );
  const stopEvents = scope.on(
    'session/event',
    (subject, event) => {
      if (event.type !== 'turn/end') return;
      const session = original(subject);
      if (deferred.get(session)?.turn === event.data.turn)
        deferred.delete(session);
      if (activeAssistantTurn.get(session) === event.data.turn)
        activeAssistantTurn.delete(session);
    },
    { global: true },
  );
  const stopDisposed = scope.on(
    'agent/disposed',
    ({ agent }) => {
      const session = original(agent.session);
      deferred.delete(session);
      activeAssistantTurn.delete(session);
    },
    { global: true },
  );
  const stopStream = scope.on(
    'llm/stream',
    async function* (request, next) {
      const session = request.sessionId
        ? original(scope.sessions.get(request.sessionId))
        : undefined;
      const turn = session ? delegations.turn(session) : null;
      if (
        request.purpose === 'compaction' &&
        !request.signal?.aborted &&
        !lifetime.aborted &&
        session &&
        turn != null &&
        delegations.isDeferredPreStepCompaction(session, turn) &&
        compactionOpenings.get(session)?.turn === turn
      ) {
        const range = extractPreTurnCompactionRange(session, request.messages);
        if (range) deferred.set(session, { turn, ...range });
        else
          scope.logger?.warn?.(
            'Deferred automation compaction skipped: pre-turn compaction range unavailable',
            { turn },
          );
        throw Error(
          'Deferred pre-step compaction until durable turn input is recorded',
        );
      }
      if (
        !request.purpose &&
        !request.signal?.aborted &&
        !lifetime.aborted &&
        session &&
        turn != null &&
        activeAssistantTurn.get(session) === turn &&
        deferred.get(session)?.turn === turn
      ) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: {
              code: DEFERRED_AUTOMATION_COMPACTION_CODE,
              message:
                'Running deferred pressure compaction after durable turn input',
            },
          },
        };
        return;
      }
      yield* next();
    },
    { global: true, prepend: true },
  );
  const stopRequestError = scope.on(
    'agent/request-error',
    async ({ agent, turn, failure, signal: reqSignal }, next) => {
      if (failure?.code !== DEFERRED_AUTOMATION_COMPACTION_CODE) return next();
      const session = original(agent.session);
      const pending = deferred.get(session);
      if (!pending || pending.turn !== turn) return undefined;
      deferred.delete(session);
      const active = reqSignal
        ? globalThis.AbortSignal.any([reqSignal, lifetime])
        : lifetime;
      if (active.aborted) return undefined;
      const compaction = scope.get?.('compaction');
      const origin =
        compaction &&
        (await observePromptOrigins(
          scope,
          session,
          session.seq - 1,
          turn,
          'compaction',
          delegations,
          active,
          canCompactBeforeStep,
        ));
      const span = resolveDeferredCompactionSpan(session, pending, turn);
      if (
        compaction &&
        origin &&
        (origin.goal || origin.scheduled?.length) &&
        span
      ) {
        try {
          await compaction.compactRegion(span.start, span.end, agent, active);
        } catch (error) {
          if (active.aborted) return undefined;
          scope.logger?.warn?.(
            'Deferred automation compaction failed; continuing the turn',
            {
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
      if (active.aborted) return undefined;
      return { kind: 'retry' };
    },
    { global: true, prepend: true },
  );
  return () => {
    stopAssistantStream();
    stopEvents();
    stopDisposed();
    stopStream();
    stopRequestError();
  };
}
