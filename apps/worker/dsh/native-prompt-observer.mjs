import { accountNativePromptRequestId } from './native-inbox-facts.mjs';
import { hasDirectNativeParent } from './allrice-agent-tree.mjs';
import { Buffer } from 'node:buffer';
import { ReadableStream } from 'node:stream/web';
import { TextEncoder } from 'node:util';
import { randomUUID } from 'node:crypto';
import { isNativeRuntimeContext } from './allrice-native-run-journal.mjs';
import {
  adoptedInput,
  isNativeContinuationInput,
} from './native-input-origin.mjs';
import { original, isNativeOrdinaryRoot } from './native-object-identity.mjs';

import {
  nativeToolExecution,
  isVocationalTool,
  readVocationalToolVersions,
  readMemoryToolVersions,
  witnessedNativeTools,
  publishedMemoryTools,
  isUnknownMemoryResult,
  quotedMemoryVersion,
  unknownMemoryText,
  nativeMemoryCallReference,
  unknownMemoryReply,
} from './native-tool-proof.mjs';

/** Carry only the inbox facts for an exact scoped prompt through the existing
 * authenticated owner transport. A waiter is registered before dispatch. */
export function observeNativePrompts(
  scope,
  lifetime,
  capture,
  recordSkillResource,
  recordAccountToolDenial,
) {
  const observers = new Map();
  const sources = new Map();
  const turns = new WeakMap();
  const attempts = new WeakMap();
  const memoryAssemblies = new WeakMap();
  const beforeMemoryAssembly = new Map();
  const memoryTool = (agent, id) =>
    original(scope.tools.get('mcp__allrice__' + id, agent));
  const currentMemoryTools = (witness) =>
    witness &&
    !witness.changed &&
    original(scope.agents.get(witness.agent.session.id)) ===
      original(witness.agent) &&
    witness.tools.memory_read === memoryTool(witness.agent, 'memory_read') &&
    witness.tools.memory_remember ===
      memoryTool(witness.agent, 'memory_remember');
  const inboxClaims = new WeakMap();
  const vocationalClaimAllowed = (sessionId) =>
    scope
      .get?.('allriceAccountGuestReady')
      ?.allowsVocationalClaim?.(sessionId) !== false;
  const teamReturnClaimAllowed = (sessionId, occurrence, name) =>
    scope
      .get?.('allriceAccountGuestReady')
      ?.allowsTeamReturnVocationalClaim?.(sessionId, occurrence, name) === true;
  const headers = {
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
  };
  const encoder = new TextEncoder();
  const sourceKey = (
    sessionId,
    parentSessionId,
    principal,
    requestId,
    continuation,
  ) =>
    JSON.stringify([
      sessionId,
      parentSessionId,
      principal,
      requestId,
      continuation === true,
    ]);
  const pending = (agent) => [...agent.inbox.nextTurn, ...agent.inbox.nextStep];
  function messageKey(agent, message) {
    const { source } = message;
    const session = agent.session;
    const continuation = isNativeContinuationInput(message);
    if (
      (source?.kind !== 'user' && !continuation) ||
      typeof source.rpcId !== 'string' ||
      source.principal?.kind !== 'allrice-d-entry' ||
      (continuation && !isNativeOrdinaryRoot(session.header))
    )
      return undefined;
    const parentSessionId =
      session.header.origin === 'subagent'
        ? session.header.parentSession
        : undefined;
    if (!isNativeOrdinaryRoot(session.header)) {
      // Cold resume owns the inbox before it announces subagent/start.
      const parent =
        parentSessionId && original(scope.agents.get(parentSessionId));
      if (!hasDirectNativeParent(scope, original(agent), parent))
        return undefined;
    }
    const requestId = accountNativePromptRequestId(source);
    if (requestId === undefined) return undefined;
    return sourceKey(
      session.id,
      parentSessionId,
      source.principal.scopeId,
      requestId,
      continuation,
    );
  }
  const matches = (agent, message) =>
    sources.get(messageKey(agent, message)) ?? [];
  scope.on(
    'agent/inbox/inserted',
    ({ agent, message }) => {
      for (const observer of matches(agent, message)) {
        if (
          (observer.resumeMessageId
            ? observer.resumeMessageId !== message.id
            : observer.existing.has(message.id)) ||
          (observer.itemId && observer.itemId !== message.id) ||
          observer.turn !== undefined ||
          (observer.continuation &&
            !agent.inbox.nextTurn.some(({ id }) => id === message.id))
        )
          continue;
        if (capture?.() && !observer.continuation) {
          const inTurn = agent.inbox.nextTurn.some(
            ({ id }) => id === message.id,
          );
          const inStep = agent.inbox.nextStep.some(
            ({ id }) => id === message.id,
          );
          observer.humanKind =
            inTurn === inStep
              ? null
              : inTurn
                ? 'ordinary-human-message'
                : 'adopted-steering';
        }
        if (observer.itemId) continue;
        observer.itemId = message.id;
        observer.send('inserted ' + JSON.stringify({ messageId: message.id }));
      }
    },
    { global: true },
  );
  scope.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      const session = original(agent.session);
      if (capture?.() && !isNativeRuntimeContext(message.source)) {
        const previous = inboxClaims.get(session);
        inboxClaims.set(session, {
          turn,
          pending: true,
          // Claims are synchronous before the committed step/start event.
          messageId:
            previous?.turn === turn && previous.pending ? null : message.id,
        });
      }
      const claiming = [...matches(agent, message)].filter(
        (observer) =>
          observer.itemId === message.id && observer.turn === undefined,
      );
      if (claiming.length === 1) claiming[0].selectModel?.(agent);
      for (const observer of claiming) {
        observer.turn = turn;
        if (capture?.())
          observer.contentDigest = adoptedInput(message)?.digest ?? null;
        let active = turns.get(session);
        if (!active) turns.set(session, (active = new Map()));
        let claimed = active.get(turn);
        if (!claimed) active.set(turn, (claimed = new Set()));
        claimed.add(observer);
        observer.unclaim = () => {
          claimed.delete(observer);
          if (claimed.size === 0) active.delete(turn);
        };
        observer.send(
          'claimed ' + JSON.stringify({ messageId: message.id, turn }),
        );
      }
    },
    { global: true },
  );
  scope.on(
    'agent/inbox/discarded',
    ({ agent, message }) => {
      for (const observer of matches(agent, message)) {
        if (observer.itemId !== message.id) continue;
        // rc.2 queue edit replaces in place. Queue steer removes and immediately
        // reinserts the same occurrence in its synchronous native command.
        globalThis.queueMicrotask(() => {
          if (!observers.has(observer.id) || observer.turn !== undefined)
            return;
          try {
            if (!pending(agent).some((item) => item.id === message.id))
              observer.finish('discarded');
          } catch {
            observer.finish(); // Loss of the inbox source cannot prove discard.
          }
        });
      }
    },
    { global: true },
  );
  scope.on(
    'session/event',
    (session, event) => {
      const native = original(session);
      if (event.type === 'step/start') {
        const claim = inboxClaims.get(native);
        if (claim?.turn === event.data.turn) claim.pending = false;
      }
      if (event.type !== 'turn/end') return;
      if (inboxClaims.get(native)?.turn === event.data.turn)
        inboxClaims.delete(native);
      for (const observer of turns
        .get(original(session))
        ?.get(event.data.turn) ?? [])
        observer.finish('ended');
    },
    { global: true },
  );
  if (capture) {
    lifetime.addEventListener('abort', () => beforeMemoryAssembly.clear(), {
      once: true,
    });
    scope.on(
      'agent/disposed',
      ({ agent }) => {
        beforeMemoryAssembly.delete(original(agent.session));
      },
      { global: true },
    );
    scope.on(
      'tools/change',
      () => {
        // rc.2 broadcasts registry changes without a scope. Check only the
        // two definitions visible to each active memory-capable attempt.
        for (const witness of beforeMemoryAssembly.values()) {
          if (!currentMemoryTools(witness)) witness.changed = true;
        }
      },
      { global: true, prepend: true },
    );
    scope.on(
      'system-prompt/assemble',
      (_presentation, context, next) => {
        const agent = context.agent;
        const step = context.toolStep;
        if (
          capture() &&
          agent &&
          step &&
          original(step.agent) === original(agent) &&
          original(scope.agents.get(agent.session.id)) === original(agent)
        ) {
          const session = original(agent.session);
          const before = beforeMemoryAssembly.get(session);
          const tool = (id) => {
            const definition = before?.tools[id];
            return currentMemoryTools(before) &&
              publishedMemoryTools.has(definition) &&
              step.declarations.some((entry) => original(entry) === definition)
              ? definition
              : null;
          };
          // One assembly per step. An unrelated/re-entrant assembly is not an
          // authority for this stream, even if it used the same wire schema.
          if (memoryAssemblies.has(session))
            memoryAssemblies.set(session, null);
          else
            memoryAssemblies.set(session, {
              memory_read: tool('memory_read'),
              memory_remember: tool('memory_remember'),
            });
        }
        return next();
      },
      // RC.4 presents only the prompt text in this hook. The native ToolStep
      // owns executable declarations; the model gate still checks disclosure.
      { global: true },
    );
    scope.on(
      'agent/assistant-stream',
      ({ agent, frame }) => {
        const session = original(agent.session);
        if (frame.type === 'start') {
          attempts.set(session, {
            id: frame.attemptId,
            turn: frame.turn,
            step: frame.step,
            cursor: session.seq - 1,
            memoryTools: memoryAssemblies.get(session),
            memoryToolWitness: beforeMemoryAssembly.get(session),
            calls: new Map(),
            dispatched: new Set(),
          });
        } else if (frame.type === 'end') {
          const attempt = attempts.get(session);
          if (
            attempt?.id !== frame.attemptId ||
            !(attempt.human || attempt.teamReturn)
          )
            return;
          if (
            frame.outcome.kind === 'committed' &&
            frame.outcome.eventType === 'assistant/message' &&
            attempt.assistant?.seq === frame.outcome.seq
          ) {
            attempt.assistantSeq = frame.outcome.seq;
          } else {
            attempts.delete(session);
          }
        }
      },
      { global: true },
    );
    scope.on(
      'session/event',
      (subject, event) => {
        const session = original(subject);
        if (event.type === 'turn/start' || event.type === 'step/end') {
          beforeMemoryAssembly.delete(session);
          const agent = scope.agents.get(session.id);
          if (
            agent &&
            original(agent.session) === session &&
            capture() &&
            !lifetime.aborted
          ) {
            const tools = {
              memory_read: memoryTool(agent, 'memory_read'),
              memory_remember: memoryTool(agent, 'memory_remember'),
            };
            if (
              publishedMemoryTools.has(tools.memory_read) ||
              publishedMemoryTools.has(tools.memory_remember)
            )
              beforeMemoryAssembly.set(session, {
                agent,
                tools,
                changed: false,
              });
          }
        }
        if (event.type === 'turn/end') beforeMemoryAssembly.delete(session);
        if (event.type === 'step/end' || event.type === 'turn/end') {
          attempts.delete(session);
          memoryAssemblies.delete(session);
        }
        const attempt = attempts.get(session);
        if (!(attempt?.human || attempt?.teamReturn)) return;
        if (
          event.type === 'assistant/message' &&
          event.data.turn === attempt.turn &&
          event.data.step === attempt.step
        ) {
          attempt.assistant = event;
        }
        if (event.type !== 'tool/call') return;
        const { turn, step, callId, name } = event.data;
        if (
          attempt.assistantSeq === undefined ||
          attempt.assistantSeq >= event.seq ||
          turn !== attempt.turn ||
          step !== attempt.step
        )
          return;
        const blocks = attempt.assistant.data.message.content.filter(
          (block) => block.type === 'tool-call' && block.id === callId,
        );
        if (
          blocks.length !== 1 ||
          blocks[0].name !== name ||
          attempt.dispatched.has(callId)
        )
          return;
        const agent = scope.agents.get(session.id);
        const definition = agent && original(scope.tools.get(name, agent));
        // Unregistered names never occupy a pending witness slot. Ordinary
        // result samples do not consume the opt-in tools' pending budget.
        if (
          !definition ||
          (attempt.calls.size >= 64 && !witnessedNativeTools.has(definition))
        )
          return;
        attempt.calls.set(
          callId,
          attempt.calls.has(callId)
            ? null
            : {
                callId,
                name,
                sequence: event.seq,
                argumentsJson: event.data.arguments,
                assistantArgumentsJson: blocks[0].arguments,
              },
        );
      },
      { global: true },
    );
    scope.on(
      'tools/execute',
      nativeToolExecution({
        scope,
        capture,
        lifetime,
        attempts,
        observers,
        inboxClaims,
        teamReturnClaimAllowed,
        vocationalClaimAllowed,
        currentMemoryTools,
        recordSkillResource,
        recordAccountToolDenial,
      }),
    );
  }
  function attest(session, id, cursor, turn, human, memoryWriteText = null) {
    if (!human) return { human: null, proofState: 'no-unique-text' };
    const attempt = attempts.get(original(session));
    if (
      !attempt ||
      attempt.id !== id ||
      attempt.cursor !== cursor ||
      attempt.turn !== turn ||
      human.occurrence.parentSessionId
    )
      return { human: null, proofState: 'no-matching-attempt' };
    const { occurrence } = human;
    const allClaims = inboxClaims.get(original(session));
    if (
      allClaims?.turn !== turn ||
      allClaims.messageId !== occurrence.messageId
    )
      return { human: null, proofState: 'competing-inbox-input' };
    const key = sourceKey(
      occurrence.sessionId,
      undefined,
      occurrence.scopeId,
      occurrence.requestId,
    );
    const claims = [...(sources.get(key) ?? [])].filter(
      (observer) =>
        observer.turn === turn &&
        observer.itemId === occurrence.messageId &&
        observer.contentDigest === human.digest &&
        observer.humanKind,
    );
    if (claims.length !== 1)
      return { human: null, proofState: 'no-matching-claim' };
    attempt.observer = claims[0];
    if (teamReturnClaimAllowed(session.id, occurrence)) {
      if (claims[0].humanKind !== 'ordinary-human-message')
        return { human: null, proofState: 'no-matching-claim' };
      attempt.teamReturn = { ...human, kind: 'team-return' };
      return {
        human: null,
        teamReturn: attempt.teamReturn,
        proofState: 'adopted',
      };
    }
    attempt.human = { ...human, kind: claims[0].humanKind };
    attempt.memoryWriteText = memoryWriteText;
    return { human: attempt.human, proofState: 'adopted' };
  }
  const read = (value, request, selectModel) => {
    const notFound = () => new globalThis.Response(null, { status: 404 });
    if (
      typeof value?.id !== 'string' ||
      value.id.length !== 36 ||
      typeof value.sessionId !== 'string' ||
      (value.parentSessionId !== undefined &&
        (typeof value.parentSessionId !== 'string' ||
          !value.parentSessionId ||
          value.parentSessionId === value.sessionId)) ||
      typeof value.scopeId !== 'string' ||
      value.scopeId.length !== 36 ||
      typeof value.requestId !== 'string' ||
      (value.continuation !== undefined &&
        (value.continuation !== true || value.parentSessionId !== undefined)) ||
      (value.resumeMessageId !== undefined &&
        (value.continuation !== true ||
          typeof value.resumeMessageId !== 'string' ||
          !value.resumeMessageId ||
          value.resumeMessageId.length > 256))
    )
      return notFound();
    const { id, sessionId, parentSessionId, scopeId, requestId } = value;
    const key = sourceKey(
      sessionId,
      parentSessionId,
      scopeId,
      requestId,
      value.continuation,
    );
    if (value.action === 'memory-call-result') {
      const observer = observers.get(id);
      const ref = value.nativeRequestRef;
      const result = value.result;
      if (
        observer?.key !== key ||
        (ref !== null &&
          (typeof ref !== 'string' || !ref || ref.length > 256)) ||
        (result !== undefined &&
          (ref !== null ||
            !result ||
            typeof result.text !== 'string' ||
            (result.outcome !== 'result' &&
              result.outcome !== 'unknown' &&
              (result.outcome !== 'rejected' ||
                typeof result.code !== 'string' ||
                !/^[A-Z][A-Z0-9_]{0,63}$/.test(result.code))) ||
            Buffer.byteLength(result.text) >
              (observer.memoryReplies.get(value.ticket)?.vocational
                ? 128_000
                : 10_000))) ||
        !observer.memoryReplies.get(value.ticket)?.finish(result ?? ref)
      )
        return notFound();
      return globalThis.Response.json({ accepted: true });
    }
    if (value.action === 'prompt-outcome') {
      const observer = observers.get(id);
      return observer?.key === key
        ? globalThis.Response.json(
            { messageId: observer.itemId ?? null },
            { headers: { 'cache-control': 'no-store' } },
          )
        : notFound();
    }
    if (observers.has(id)) return notFound();
    const signal = globalThis.AbortSignal.any([request.signal, lifetime]);
    signal.throwIfAborted();
    const agent = scope.agents.get(sessionId);
    const existing = new Set(
      agent
        ? pending(agent)
            .filter((message) => messageKey(agent, message) === key)
            .map(({ id }) => id)
        : [],
    );
    for (const observer of sources.get(key) ?? []) {
      if (observer.itemId) existing.add(observer.itemId);
    }
    let close;
    const body = new ReadableStream({
      start(controller) {
        const send = (type) => controller.enqueue(encoder.encode(`${type}\n`));
        let group = sources.get(key);
        if (!group) sources.set(key, (group = new Set()));
        close = () => {
          if (!observers.delete(id)) return false;
          signal.removeEventListener('abort', abort);
          for (const { finish } of observer.memoryReplies.values())
            finish(null);
          group.delete(observer);
          if (group.size === 0) sources.delete(key);
          observer.unclaim?.();
          return true;
        };
        const abort = () => {
          if (close()) controller.close();
        };
        const observer = {
          id,
          key,
          continuation: value.continuation === true,
          resumeMessageId: value.resumeMessageId,
          existing,
          selectModel,
          allowPreStepCompaction: value.allowPreStepCompaction === true,
          handlerRecords: 0,
          registryResult: false,
          memoryReplies: new Map(),
          rememberOutcomeUnknown: null,
          async publishMemoryCall(fact, nativeSignal, argumentsFromTool) {
            if (value.memoryCalls !== true) return null;
            const vocational = isVocationalTool(fact.name);
            const remember =
              argumentsFromTool !== undefined &&
              fact.name === 'mcp__allrice__memory_remember';
            const ticket = randomUUID();
            const frame = JSON.stringify({ ticket, fact, argumentsFromTool });
            if (
              Buffer.byteLength(frame) >
              (vocational
                ? 8 * 1024 * 1024
                : argumentsFromTool
                  ? 24 * 1024
                  : 2500)
            )
              return argumentsFromTool
                ? {
                    outcome: 'rejected',
                    code: 'TOOL_INPUT_INVALID',
                    text: vocational
                      ? '参数编码后过大。请缩短内容后再提交。'
                      : fact.name === 'mcp__allrice__memory_read'
                        ? 'number 必须是本轮记忆索引里出现的 正整数。'
                        : '记忆参数编码后过大。请缩短 summary 或 details 后再提交。',
                  }
                : null;
            const active = globalThis.AbortSignal.any([
              nativeSignal,
              signal,
              globalThis.AbortSignal.timeout(vocational ? 670_000 : 30_000),
            ]);
            active.throwIfAborted();
            return new Promise((resolve, reject) => {
              const finish = (ref) => {
                if (!observer.memoryReplies.delete(ticket)) return false;
                active.removeEventListener('abort', cancel);
                // Tool registration changes can suppress a reply within the
                // same turn. Record the dispatched write's status here.
                if (remember && isUnknownMemoryResult(ref)) {
                  observer.rememberOutcomeUnknown ??=
                    fact.dispatch.version === quotedMemoryVersion &&
                    ref?.outcome !== 'unknown'
                      ? {
                          outcome: 'unknown',
                          text: `${unknownMemoryText}. Keep the original operation with reference ${nativeMemoryCallReference(fact)}.`,
                        }
                      : unknownMemoryReply(ref);
                }
                resolve(ref);
                return true;
              };
              const cancel = () => {
                if (finish(null) && observers.has(id) && !signal.aborted)
                  send('memory-call-cancel ' + ticket);
              };
              observer.memoryReplies.set(ticket, { finish, vocational });
              active.addEventListener('abort', cancel, { once: true });
              try {
                send('memory-call ' + frame);
              } catch (error) {
                observer.memoryReplies.delete(ticket);
                active.removeEventListener('abort', cancel);
                reject(error);
              }
            });
          },
          send,
          finish(type) {
            if (!close()) return;
            if (type) send(type);
            controller.close();
          },
        };
        observers.set(id, observer);
        group.add(observer);
        signal.addEventListener('abort', abort, { once: true });
        send('ready');
      },
      cancel() {
        close?.();
      },
    });
    return new globalThis.Response(body, { headers });
  };
  read.claimed = (session, message, turn) => {
    const agent = scope.agents.get(session.id);
    if (!agent || original(agent.session) !== original(session)) return false;
    for (const entry of matches(agent, message))
      if (entry.itemId === message.id && entry.turn === turn) return true;
    return false;
  };
  return Object.assign(read, {
    attest,
    canCompactBeforeStep(occurrence) {
      const {
        sessionId,
        parentSessionId,
        scopeId,
        requestId,
        messageId,
        turn,
        continuation,
      } = occurrence;
      if (parentSessionId !== undefined) return false;
      const group = sources.get(
        sourceKey(sessionId, parentSessionId, scopeId, requestId, continuation),
      );
      return (
        group?.size === 1 &&
        [...group].some(
          (observer) =>
            observer.allowPreStepCompaction &&
            observer.itemId === messageId &&
            observer.turn === turn,
        )
      );
    },
    vocationalClaim(session, origin) {
      const occurrence = origin?.request?.human?.occurrence;
      if (
        !occurrence ||
        occurrence.sessionId !== session.id ||
        occurrence.parentSessionId ||
        origin.delegated ||
        origin.inherited.length ||
        origin.scheduled?.length ||
        origin.goal
      )
        return false;
      const native = original(session);
      const claim = inboxClaims.get(native);
      const attempt = attempts.get(native);
      if (
        claim?.messageId !== occurrence.messageId ||
        claim.turn !== occurrence.turn ||
        attempt?.turn !== occurrence.turn
      )
        return false;
      if (teamReturnClaimAllowed(session.id, occurrence))
        return origin.prompts.length === 1 ? 'team-return' : false;
      return vocationalClaimAllowed(session.id);
    },
    recordVocationalDispatch(session, tools) {
      const attempt = attempts.get(original(session));
      if (attempt)
        attempt.vocationalTools = readVocationalToolVersions(
          scope,
          session,
          tools,
        );
    },
    returnVocationalTools(session, attemptId) {
      const attempt = attempts.get(original(session));
      return attempt?.id === attemptId ? (attempt.vocationalTools ?? []) : [];
    },
    memoryToolVersions(session, attemptId, toolSchemas) {
      const attempt = attempts.get(original(session));
      return readMemoryToolVersions(
        scope,
        session,
        toolSchemas,
        attempt?.id === attemptId &&
          currentMemoryTools(attempt.memoryToolWitness)
          ? attempt.memoryTools
          : null,
      );
    },
  });
}
