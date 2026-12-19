import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isNativeOrdinaryRoot, original } from './native-object-identity.mjs';

function matchesCommittedToolArguments(call, args) {
  try {
    const dispatched =
      typeof call.argumentsJson === 'string'
        ? JSON.parse(call.argumentsJson)
        : call.argumentsJson;
    return (
      isDeepStrictEqual(dispatched, args) &&
      isDeepStrictEqual(JSON.parse(call.assistantArgumentsJson), args)
    );
  } catch {
    return false;
  }
}

const nativeToolBodyClaims = new Map();
export const witnessedNativeTools = new WeakSet();
export const publishedMemoryTools = new WeakMap();
const hostMemoryTools = new WeakSet();
export const publishedVocationalTools = new WeakMap();
export const isVocationalTool = (name) =>
  name.startsWith('mcp__allrice__vocational_');
const workspaceExportTool = 'mcp__allrice__vocational_workspace_export_create';
const readOnlyVocationalTools = new Set(
  [
    'workspace_document_read',
    'workspace_skill_read',
    'market_quote',
    'market_history',
    'wechat_article_read',
    'wechat_article_search',
  ].map((name) => 'mcp__allrice__vocational_' + name),
);
const scheduleMutationTools = new Set([
  'schedule_create',
  'schedule_edit',
  'schedule_update',
  'schedule_delete',
]);
const memoryCallUnavailable = 'Native memory call unavailable';
const vocationalCallUnavailable = 'Native vocational call unavailable';

const workspaceExportCallHistoryLimit = 512;

export function workspaceExportJournal(session, currentTurn, currentCallId) {
  const confirmed = [];
  const unconfirmed = [];
  const keys = new Map();
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index--) {
    const { type, data } = events[index];
    if (type === 'turn/start') keys.delete(data.turn);
    if (type !== 'tool/result' && type !== 'tool/call') continue;
    let turn = keys.get(data.turn);
    if (!turn) keys.set(data.turn, (turn = new Set()));
    if (type === 'tool/result' && !data.message.isError)
      turn.add(data.message.toolCallId);
    if (type === 'tool/call') {
      const delivered = turn.delete(data.callId);
      if (data.name !== workspaceExportTool) continue;
      if (data.turn !== currentTurn || data.callId !== currentCallId) {
        const calls = delivered ? confirmed : unconfirmed;
        if (calls.length < workspaceExportCallHistoryLimit)
          calls.push({ turn: data.turn, callId: data.callId });
      }
      if (
        confirmed.length === workspaceExportCallHistoryLimit &&
        unconfirmed.length === workspaceExportCallHistoryLimit
      )
        break;
    }
  }
  return {
    confirmedWorkspaceExportCalls: confirmed,
    priorUnconfirmedWorkspaceExportCalls: unconfirmed,
  };
}
export const unknownMemoryText =
  'Memory outcome is unknown. Do not retry. Check current entries in 员工记忆';
const unknownMemoryCandidate = Object.freeze({
  outcome: 'unknown',
  text: unknownMemoryText + '.',
});
export const isUnknownMemoryResult = (result) =>
  result?.outcome !== 'result' && result?.outcome !== 'rejected';
export const unknownMemoryReply = (result) =>
  result?.outcome === 'unknown' && typeof result.text === 'string'
    ? result
    : unknownMemoryCandidate;

// Only the exact, sealed registration may opt in. A successful around-dispatch
// result, on its own, cannot mark entry into the registered implementation.
export function withNativeToolEvidence(tool, version) {
  if (typeof version !== 'string' || !version || version.length > 256)
    throw Error('Native tool evidence requires a sealed version');
  const wrapped = {
    ...tool,
    execute(args, exec) {
      exec.signal.throwIfAborted();
      if (!nativeToolBodyClaims.get(exec.token)?.(wrapped, version))
        throw Error('Native tool invocation proof is unavailable');
      return tool.execute(args, exec);
    },
  };
  witnessedNativeTools.add(wrapped);
  return wrapped;
}

export function withVocationalToolPublication(tool, version) {
  if (!isVocationalTool(tool.name) || !/^sha256:[a-f0-9]{64}$/.test(version))
    throw Error('Invalid native vocational tool registration');
  const wrapped = {
    ...tool,
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const result = await nativeToolBodyClaims.get(exec.token)?.(
        wrapped,
        version,
        args,
      );
      exec.signal.throwIfAborted();
      if (typeof result?.text !== 'string')
        throw Error(vocationalCallUnavailable);
      return result.text;
    },
  };
  witnessedNativeTools.add(wrapped);
  publishedVocationalTools.set(wrapped, version);
  return wrapped;
}

export function readVocationalToolVersions(scope, session, toolSchemas) {
  const agent = scope.agents.get(session.id);
  if (
    !agent ||
    !isNativeOrdinaryRoot(session.header) ||
    original(agent.session) !== original(session)
  )
    return [];
  return (toolSchemas ?? []).flatMap((schema) => {
    if (!isVocationalTool(schema.name)) return [];
    const definition = original(scope.tools.get(schema.name, agent));
    const version = publishedVocationalTools.get(definition);
    if (
      !version ||
      schema.description !== definition.description ||
      schema.deferLoading === true ||
      !isDeepStrictEqual(schema.parameters, definition.parameters)
    )
      throw Error('Native vocational schema is unavailable');
    return [{ name: schema.name, version }];
  });
}

// The future sealed memory registration must use this wrapper around the
// actual implementation. Merely returning from a waterfall cannot authorize it.
export function withNativeMemoryToolPublication(
  tool,
  version,
  executeInHost = false,
) {
  if (
    !['mcp__allrice__memory_read', 'mcp__allrice__memory_remember'].includes(
      tool.name,
    ) ||
    typeof version !== 'string' ||
    !version ||
    version.length > 256
  )
    throw Error('Invalid native memory tool registration');
  const execute = tool.execute.bind(tool);
  const wrapped = {
    ...tool,
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const ref = await nativeToolBodyClaims.get(exec.token)?.(
        wrapped,
        version,
        args,
      );
      exec.signal.throwIfAborted();
      if (
        executeInHost ? typeof ref?.text !== 'string' : typeof ref !== 'string'
      )
        throw Error(memoryCallUnavailable);
      return execute(args, exec, ref);
    },
  };
  witnessedNativeTools.add(wrapped);
  publishedMemoryTools.set(wrapped, version);
  if (executeInHost) hostMemoryTools.add(wrapped);
  return wrapped;
}

export function installNativeMemoryTools(scope, definitions) {
  if (
    !Array.isArray(definitions) ||
    definitions.length !== 2 ||
    definitions[0]?.id !== 'memory_read' ||
    definitions[1]?.id !== 'memory_remember'
  )
    throw Error('Invalid native memory tool configuration');
  const names = new Set(definitions.map(({ id }) => 'mcp__allrice__' + id));
  for (const { id, version, description, parameters } of definitions) {
    if (scope.tools.get('mcp__allrice__' + id))
      throw Error('Native memory tool is already registered');
    scope.tools.register(
      withNativeMemoryToolPublication(
        {
          name: 'mcp__allrice__' + id,
          description,
          parameters,
          output: {
            schema: { type: 'string' },
            render: (_ctx, text) => [{ type: 'text', text }],
          },
          execute(_args, _exec, result) {
            return result.text;
          },
        },
        version,
        true,
      ),
    );
  }
  scope.on(
    'system-prompt/assemble',
    async (_assembly, context, next) => {
      const prompt = await next();
      if (context.agent && isNativeOrdinaryRoot(context.agent.session.header))
        return prompt;
      return {
        ...prompt,
        tools: prompt.tools.filter(({ name }) => !names.has(name)),
      };
    },
    { global: true, prepend: true },
  );
  return [...names].map((name) => scope.tools.get(name));
}

export function readMemoryToolVersions(scope, session, toolSchemas, selected) {
  const agent = scope.agents.get(session.id);
  if (!agent || original(agent.session) !== original(session) || !toolSchemas)
    return null;
  const version = (toolId) => {
    const name = 'mcp__allrice__' + toolId;
    const found = toolSchemas.filter((schema) => schema.name === name);
    const tool = original(scope.tools.get(name, agent));
    const registered = tool && publishedMemoryTools.get(tool);
    return registered &&
      tool === selected?.[toolId] &&
      found.length === 1 &&
      found[0].description === tool.description &&
      (found[0].deferLoading === true) === (tool.deferLoading === true) &&
      isDeepStrictEqual(found[0].parameters, tool.parameters)
      ? registered
      : null;
  };
  return {
    memory_read: version('memory_read'),
    memory_remember: version('memory_remember'),
  };
}

// The rc.2 prompt controller exchanges scoped upload receipts for durable

export const quotedMemoryVersion = 'allrice-native-employee-memory-v4';
const digestMemoryFields = (fields) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex');

// Match the Host's native occurrence reference, even when its reply is lost.
export function nativeMemoryCallReference(fact) {
  const { occurrence } = fact.human;
  const h = digestMemoryFields([
    'native-memory-call-v4',
    occurrence.scopeId,
    occurrence.sessionId,
    occurrence.requestId,
    occurrence.messageId,
    fact.attemptId,
    fact.sequence,
    fact.callId,
  ]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function proveNativeMemoryFact(args, adoptedText) {
  if (!args || typeof args !== 'object') return null;
  const { action, number, memoryClass, reason, keepNumber } = args;
  if (action === 'forget')
    return {
      actionDigest:
        'sha256:' +
        digestMemoryFields([
          action,
          number ?? null,
          reason ?? null,
          keepNumber ?? null,
        ]),
    };
  if (
    !['remember', 'update'].includes(action) ||
    typeof args.summary !== 'string' ||
    (args.details != null && typeof args.details !== 'string') ||
    (args.rememberInstruction !== undefined &&
      typeof args.rememberInstruction !== 'string')
  )
    return null;

  const oneLine = (text) => text.replace(/[\r\n\u2028\u2029]/gu, ' ');
  const summary = oneLine(args.summary).trim();
  const details = args.details?.trim() ? args.details : null;
  const instruction = args.rememberInstruction?.trim() ?? null;
  // A fact needs an extractive summary. When present, its full details must
  // be one verbatim span containing that summary, including any exceptions.
  const sources = details === null ? adoptedText.map(oneLine) : adoptedText;
  const quote = details ?? summary;
  if (!summary || !oneLine(quote).includes(summary)) return null;
  const hasQuote = sources.some((text, index) => {
    const start = text.indexOf(quote);
    if (start < 0 || instruction === null) return start >= 0;
    // The declared explicit instruction must be independently quoted from
    // this same adopted message. The model judges its meaning.
    return (
      instruction.length > 0 &&
      (text.slice(0, start).includes(instruction) ||
        text.slice(start + quote.length).includes(instruction) ||
        adoptedText.some(
          (block, i) => i !== index && block.includes(instruction),
        ))
    );
  });
  if (!hasQuote) return null;
  return {
    actionDigest:
      'sha256:' +
      digestMemoryFields([
        action,
        action === 'update' ? number : null,
        summary,
        details,
        memoryClass ?? 'work_note',
        instruction,
      ]),
  };
}

// The Prompt observer owns the attempt and inbox claims for this middleware.
export function nativeToolExecution({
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
}) {
  return async (exec, next) => {
    if (
      !capture() ||
      lifetime.aborted ||
      exec.signal.aborted ||
      exec.parent !== undefined ||
      !exec.agent
    )
      return next();
    const session = original(exec.agent.session);
    const attempt = attempts.get(session);
    const call = attempt?.calls.get(exec.callId);
    const observer = attempt?.observer;
    const adopted = attempt?.teamReturn ?? attempt?.human;
    const definition = original(scope.tools.get(exec.name, exec.agent));
    if (
      !definition ||
      call?.name !== exec.name ||
      !observer ||
      !adopted ||
      (attempt.teamReturn && !publishedVocationalTools.has(definition)) ||
      original(scope.agents.get(session.id)) !== original(exec.agent) ||
      !observers.has(observer.id) ||
      (observer.registryResult && !witnessedNativeTools.has(definition))
    )
      return next();
    attempt.calls.delete(exec.callId);
    attempt.dispatched.add(exec.callId);
    let sealedVersion;
    let vocationalDispatched = false;
    let vocationalReadOnly = readOnlyVocationalTools.has(exec.name);
    if (nativeToolBodyClaims.has(exec.token)) return next();
    const vocational = publishedVocationalTools.has(definition);
    let inputRejection;
    let resourceReceipt;
    const acceptReply = (reply) => {
      if (
        vocational &&
        (reply?.outcome === 'result' || reply?.outcome === 'rejected') &&
        reply.skillSource &&
        typeof reply.text === 'string' &&
        typeof reply.skillSource.name === 'string' &&
        /^sha256:[a-f0-9]{64}$/.test(reply.skillSource.revision)
      )
        resourceReceipt = reply;
      if (reply?.outcome === 'unknown') {
        inputRejection = { code: 'TOOL_OUTCOME_UNKNOWN', text: reply.text };
        return null;
      }
      if (reply?.outcome !== 'rejected') return reply;
      inputRejection = reply;
      // Hold details until this exact invocation reaches DSH's result seam.
      return null;
    };
    nativeToolBodyClaims.set(exec.token, (wrapped, version, args) => {
      if (
        wrapped !== definition ||
        sealedVersion ||
        exec.signal.aborted ||
        !capture() ||
        !observers.has(observer.id) ||
        (!publishedMemoryTools.has(wrapped) &&
          !publishedVocationalTools.has(wrapped) &&
          observer.handlerRecords >= 7)
      )
        return false;
      sealedVersion = version;
      if (publishedVocationalTools.get(wrapped) === version) {
        const claimed = inboxClaims.get(session);
        if (
          claimed?.turn !== attempt.turn ||
          claimed.messageId !== adopted.occurrence.messageId ||
          !isNativeOrdinaryRoot(session.header) ||
          (attempt.teamReturn
            ? !attempt.vocationalTools?.some(
                ({ name, version: offered }) =>
                  name === exec.name && offered === version,
              ) ||
              !teamReturnClaimAllowed(session.id, adopted.occurrence, exec.name)
            : !vocationalClaimAllowed(session.id))
        )
          return false;
        if (!matchesCommittedToolArguments(call, args)) return false;
        if (
          exec.name === 'mcp__allrice__vocational_author_personal_skill' &&
          args?.operation === 'read_resource'
        )
          vocationalReadOnly = true;
        vocationalDispatched = true;
        return observer
          .publishMemoryCall(
            {
              attemptId: attempt.id,
              assistantSequence: attempt.assistantSeq,
              callId: call.callId,
              name: call.name,
              sequence: call.sequence,
              ...(attempt.teamReturn
                ? { teamReturn: attempt.teamReturn }
                : { human: attempt.human }),
              executionSessionRef: session.id,
              executionParentRef: null,
              dispatch: { kind: 'sealed-handler', version },
              ...(call.name === workspaceExportTool &&
                workspaceExportJournal(session, attempt.turn, call.callId)),
            },
            exec.signal,
            { value: args },
          )
          .then((result) =>
            capture() &&
            observers.has(observer.id) &&
            attempts.get(session) === attempt &&
            inboxClaims.get(session) === claimed &&
            original(scope.tools.get(exec.name, exec.agent)) === wrapped
              ? acceptReply(result)
              : null,
          );
      }
      if (publishedMemoryTools.has(wrapped)) {
        const toolId = wrapped.name.slice('mcp__allrice__'.length);
        const inHost = hostMemoryTools.has(wrapped);
        if (
          !currentMemoryTools(attempt.memoryToolWitness) ||
          attempt.memoryTools?.[toolId] !== wrapped
        )
          return false;
        const claimed = inboxClaims.get(session);
        if (
          claimed?.turn !== attempt.turn ||
          claimed.messageId !== attempt.human.occurrence.messageId
        )
          return false;
        const remember = inHost && toolId === 'memory_remember';
        // A sibling may still be running. Use the assistant's committed
        // batch for the same-step schedule write before any result exists.
        if (
          toolId === 'memory_remember' &&
          (!attempt.memoryWriteText ||
            !isNativeOrdinaryRoot(session.header) ||
            attempt.assistant.data.message.content.some(
              (block) =>
                block.type === 'tool-call' &&
                scheduleMutationTools.has(block.name),
            ))
        )
          return inHost
            ? acceptReply({
                outcome: 'rejected',
                code: 'MEMORY_SOURCE_DENIED',
                text: '仅可使用当前唯一已采用的真人纯文本，不得包含附件或外部工具内容。',
              })
            : false;
        // A sibling tool can finish before this handler starts. Use only
        // arguments already committed in the same assistant message.
        if (remember && !matchesCommittedToolArguments(call, args))
          return false;
        if (remember && observer.rememberOutcomeUnknown)
          return acceptReply({
            outcome: 'rejected',
            code: 'MEMORY_PREDECESSOR_UNKNOWN',
            text: '前一项记忆操作的结果待核对。本项未执行。',
          });
        const memoryFact =
          remember && version === quotedMemoryVersion
            ? proveNativeMemoryFact(args, attempt.memoryWriteText)
            : null;
        return observer
          .publishMemoryCall(
            {
              attemptId: attempt.id,
              assistantSequence: attempt.assistantSeq,
              callId: call.callId,
              name: call.name,
              sequence: call.sequence,
              human: attempt.human,
              executionSessionRef: session.id,
              executionParentRef:
                session.header.origin === 'subagent'
                  ? session.header.parentSession
                  : null,
              dispatch: { kind: 'sealed-handler', version },
              ...(memoryFact && { memoryFact }),
            },
            exec.signal,
            inHost ? { value: args } : undefined,
          )
          .catch(() => null)
          .then((ref) => {
            if (
              capture() &&
              observers.has(observer.id) &&
              attempts.get(session) === attempt &&
              inboxClaims.get(session) === claimed &&
              currentMemoryTools(attempt.memoryToolWitness)
            ) {
              if (remember && isUnknownMemoryResult(ref))
                return acceptReply(
                  observer.rememberOutcomeUnknown ?? unknownMemoryReply(ref),
                );
              return inHost ? acceptReply(ref) : ref;
            }
            return null;
          });
      }
      observer.handlerRecords++;
      return true;
    });
    let result;
    try {
      result = await next();
    } finally {
      nativeToolBodyClaims.delete(exec.token);
    }
    const claimed = inboxClaims.get(session);
    if (
      resourceReceipt &&
      !result.isError &&
      result.value === resourceReceipt.text
    )
      recordSkillResource?.(session, exec.callId, resourceReceipt.skillSource, [
        { type: 'text', text: resourceReceipt.text },
      ]);
    // DSH accepts structured failures from tools/execute. The relocated
    // Guest owner can project the authorized receipt without loading DSH.
    if (
      (inputRejection || (vocational && sealedVersion)) &&
      result.isError &&
      result.error.message ===
        (vocational ? vocationalCallUnavailable : memoryCallUnavailable) &&
      !exec.signal.aborted &&
      !lifetime.aborted &&
      capture() &&
      attempts.get(session) === attempt &&
      claimed?.turn === attempt.turn &&
      claimed.messageId === adopted.occurrence.messageId &&
      definition === original(scope.tools.get(exec.name, exec.agent)) &&
      observers.has(observer.id) &&
      (vocational || currentMemoryTools(attempt.memoryToolWitness))
    ) {
      const recordRejection = (feedback) => {
        if (attempt.teamReturn && vocational)
          recordAccountToolDenial?.(session, {
            version: 1,
            phase: 'tool-denial',
            assistantSeq: attempt.assistantSeq,
            callSeq: call.sequence,
            feedback,
          });
      };
      if (!inputRejection) {
        const unknownOutcome = vocationalDispatched && !vocationalReadOnly;
        const text = unknownOutcome
          ? '暂时无法确认本次职业工具调用的结果。请先核对原调用记录，避免重复执行。'
          : vocationalDispatched
            ? '本次只读工具暂不可用。'
            : '本次职业工具调用未通过执行前校验，请核对后再试。';
        if (!vocationalDispatched) recordRejection(text);
        return {
          ...result,
          error: {
            ...result.error,
            message: text,
            info: {
              name: 'Error',
              code: unknownOutcome
                ? 'TOOL_OUTCOME_UNKNOWN'
                : vocationalDispatched
                  ? 'TOOL_RESULT_UNAVAILABLE'
                  : 'TOOL_ADMISSION_FAILED',
            },
          },
          content: [{ type: 'text', text: 'Error: ' + text }],
        };
      }
      const { code, text, fields } = inputRejection;
      const names = Array.isArray(fields)
        ? [
            ...new Set(
              fields.filter(
                (value) =>
                  typeof value === 'string' &&
                  value.length <= 64 &&
                  /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,4}$/i.test(value),
              ),
            ),
          ]
            .sort()
            .slice(0, 16)
        : [];
      if (code !== 'TOOL_OUTCOME_UNKNOWN')
        recordRejection(
          resourceReceipt
            ? '本次资料读取未执行。请核对当前技能与资源路径后再尝试。'
            : text,
        );
      const content = [{ type: 'text', text: 'Error: ' + text }];
      if (resourceReceipt === inputRejection)
        recordSkillResource?.(
          session,
          exec.callId,
          resourceReceipt.skillSource,
          content,
          true,
        );
      return {
        ...result,
        error: {
          message: text,
          info: {
            name: 'Error',
            code,
            ...(names.length && {
              reason: 'allrice-input-fields:' + names.join(','),
            }),
          },
        },
        content,
      };
    }
    // rc.2 also sends unregistered names and short-circuited failures
    // through the waterfall. Retain only a successful, still-registered call.
    if (
      !publishedMemoryTools.has(definition) &&
      !vocational &&
      !result.isError &&
      !exec.signal.aborted &&
      capture() &&
      claimed?.turn === attempt.turn &&
      claimed.messageId === adopted.occurrence.messageId &&
      definition === original(scope.tools.get(exec.name, exec.agent)) &&
      observers.has(observer.id) &&
      (sealedVersion || !observer.registryResult)
    ) {
      const fact = JSON.stringify({
        attemptId: attempt.id,
        assistantSequence: attempt.assistantSeq,
        callId: call.callId,
        name: call.name,
        sequence: call.sequence,
        human: attempt.human,
        dispatch: sealedVersion
          ? { kind: 'sealed-handler', version: sealedVersion }
          : { kind: 'registry-result' },
      });
      if (Buffer.byteLength(fact) <= 2400) {
        try {
          observer.send('tool ' + fact);
          if (!sealedVersion) observer.registryResult = true;
        } catch {
          // Losing collection cannot turn into a failed native tool.
        }
      }
    }
    return result;
  };
}
