import { Buffer } from 'node:buffer';
import { renameSync, write } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { URL } from 'node:url';
import { isDeepStrictEqual, TextEncoder } from 'node:util';
import {
  createNativeRunTerminalAttestations,
  isNativeForkHeader,
  isNativeRuntimeContext,
  readPersistedRunTerminal,
} from './allrice-native-run-journal.mjs';

import { observeNativeDeliveries } from './allrice-native-delivery-capture.mjs';
import {
  NativeScheduleSnapshotTooLarge,
  readNativeScheduleSnapshot,
} from './allrice-native-schedule-snapshot.mjs';

export const name = 'allrice-native-web-owner';
export const inject = [
  'connection',
  'webServer',
  'typertGateway',
  'appReady',
  'loader',
  'clientModules',
  'allricePrincipal',
  'workspaceRegistry',
  'sessionPersistence',
  'sessions',
  'permissionPresets',
  'sandboxPolicy',
  'approval',
];
const activeOwners = new WeakMap();
const cordisOriginal = Symbol.for('cordis.original');
const commandMemoryReady = Symbol.for('allrice.person-vm-command-memory.ready');
const original = (value) => value?.[cordisOriginal] ?? value;
const publicationCodes = new Set([
  'EACCES',
  'ECONNREFUSED',
  'ECONNRESET',
  'EEXIST',
  'EHOSTUNREACH',
  'EIO',
  'EISDIR',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'ETIMEDOUT',
]);

async function waitWhileOwned(signal, subscribe) {
  let stop, unsubscribe;
  const release = () => {
    const cancel = unsubscribe;
    unsubscribe = undefined;
    cancel?.();
  };
  try {
    return await new Promise((resolve, reject) => {
      stop = () => {
        release();
        resolve(false);
      };
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      unsubscribe = subscribe(() => resolve(true), reject);
    });
  } finally {
    release();
    signal.removeEventListener('abort', stop);
  }
}

/** One credential-free Upgrade on this sealed listener. rc.2 destroys the
 * socket for an absent route and emits this bounded reply from the real mux. */
async function confirmGatewayMux(webServer, baseUrl, signal) {
  signal.throwIfAborted();
  const { host, port, protocol } = webServer;
  if (
    !isIP(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    protocol !== 'http:'
  )
    throw Error('Native gateway listener is unavailable');
  const expected = Buffer.from('unauthorized');
  const bytes = Buffer.alloc(expected.length);
  let physicalClose, failure;
  let received = 0;
  let complete = false;
  const agent = new (class extends Agent {
    createConnection(...args) {
      const socket = super.createConnection(...args);
      physicalClose = new Promise((resolve) => socket.once('close', resolve));
      return socket;
    }
  })({ keepAlive: false });
  const invalid = () =>
    Error('Native gateway mux readiness response was invalid');
  try {
    await new Promise((resolve) => {
      const call = request(
        {
          // Node retains an IPv6 interface zone in hostname. URL does not.
          hostname: host,
          port,
          protocol,
          path: '/api/remote.mux',
          agent,
          signal,
          headers: {
            Host: new URL(baseUrl).host,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
            'Sec-WebSocket-Version': '13',
          },
        },
        (response) => {
          response.on('error', (error) => (failure ??= error));
          if (
            response.httpVersion !== '1.1' ||
            response.statusCode !== 401 ||
            response.statusMessage !== 'Unauthorized' ||
            response.headers.connection !== 'close' ||
            response.headers['content-type'] !== 'text/plain; charset=utf-8' ||
            response.headers['content-length'] !== String(expected.length)
          ) {
            failure = invalid();
            response.destroy();
            return;
          }
          response.on('data', (chunk) => {
            if (chunk.length > bytes.length - received) {
              failure = invalid();
              response.destroy();
              return;
            }
            chunk.copy(bytes, received);
            received += chunk.length;
          });
          response.once('end', () => {
            complete = received === bytes.length && bytes.equals(expected);
          });
        },
      );
      call.on('error', (error) => (failure ??= error));
      call.once('upgrade', (_response, socket) => {
        failure = invalid();
        socket.destroy();
      });
      call.once('close', resolve);
      call.end();
    });
  } finally {
    agent.destroy();
    await physicalClose;
  }
  if (failure) {
    if (
      signal.aborted &&
      failure.code === 'ABORT_ERR' &&
      failure.cause === signal.reason
    )
      throw signal.reason;
    throw failure;
  }
  signal.throwIfAborted();
  if (!complete) throw invalid();
}

/** An explicit local unloader also receives the actual profile retirement. */
export async function unloadNativeWebOwner(fiber) {
  const retire = activeOwners.get(fiber.dispose);
  if (!retire) throw Error('Native web owner retirement is unavailable');
  const results = await Promise.allSettled([retire(), fiber.dispose()]);
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length)
    throw new AggregateError(failures, 'Native web owner retirement failed');
}

/** Native local login only. This file never establishes an AllRice principal. */
async function readManagedImage(scope, request, value, owned) {
  const { ref, target } = value;
  const limit = 20 * 1024 * 1024;
  if (typeof ref?.attachmentId !== 'string' || ref.attachmentId.length > 256)
    return null;
  const within = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
  if (
    target !== null &&
    (!within(target?.width, 8192) ||
      !within(target?.height, 8192) ||
      !within(target?.maxBytes, limit))
  )
    return null;
  const active = globalThis.AbortSignal.any([request.signal, owned.signal]);
  active.throwIfAborted();
  // The native controller proves the attachment actually belongs to this
  // Session's durable content before the native store derives a variant.
  const { attachment, data } = await scope.sessionController.attachment({
    sessionId: value.sessionId,
    attachmentId: ref.attachmentId,
  });
  active.throwIfAborted();
  if (
    !within(attachment.bytes, limit) ||
    !['attachmentId', 'bytes', 'mediaType', 'width', 'height'].every(
      (key) => attachment[key] === ref[key],
    )
  )
    return null;
  if (!target) return { ref: attachment, data };
  const image = await scope.attachments.readImageRequest(
    attachment,
    target,
    active,
  );
  active.throwIfAborted();
  if (!within(image.bytes, limit)) return null;
  return { ...image, data: Buffer.from(image.data).toString('base64') };
}

function nativeOriginInput(source) {
  return ['user', 'agent-message', 'subagent-settled'].includes(source?.kind);
}

function isNativeOrdinaryRoot(header) {
  return (
    isNativeForkHeader(header) ||
    (!header.parentSession && !header.isSeeded && header.origin === undefined)
  );
}

function isNativeRpcPrompt(source) {
  return source?.kind === 'user' && typeof source.rpcId === 'string';
}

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

export function nativePromptOccurrence(session, message, turn) {
  const { source } = message;
  const parentSessionId =
    session.header.origin === 'subagent'
      ? session.header.parentSession
      : undefined;
  if (
    (!isNativeOrdinaryRoot(session.header) && !parentSessionId) ||
    !isNativeRpcPrompt(source) ||
    source.principal?.kind !== 'allrice-d-entry' ||
    typeof source.principal.scopeId !== 'string' ||
    typeof message.id !== 'string' ||
    !Number.isSafeInteger(turn) ||
    turn < 1
  )
    return null;
  return {
    sessionId: session.id,
    ...(parentSessionId && { parentSessionId }),
    scopeId: source.principal.scopeId,
    requestId: source.rpcId,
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
  const subagentEpochs = new Set();
  const relayMessageIds = [];
  for (let seq = start.seq + 1; seq <= cursor; seq++) {
    const event = events[seq];
    if (event.type === 'turn/end' || event.type === 'turn/start') return null;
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
      const delivery = readScheduledMessage(event.data);
      if (!delivery || scheduled.length === 64) return null;
      scheduled.push(delivery);
      continue;
    }
    if (!nativeOriginInput(source)) {
      unclassified ||= !isNativeRuntimeContext(source, event);
      continue;
    }
    if (isNativeRpcPrompt(source)) {
      const occurrence = readDirect(event, turn);
      if (!occurrence) return null;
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
  return {
    turn,
    prompts: [...prompts.values()],
    delegated,
    inherited: [...inherited.values()],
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
      if (direct) origin = { ...origin, prompts: [direct] };
      else if (waiting?.length)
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
    !isNativeOrdinaryRoot(session.header) ||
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
const nativeToolBodyClaims = new Map();
const witnessedNativeTools = new WeakSet();
const publishedMemoryTools = new WeakMap();
const hostMemoryTools = new WeakSet();
const publishedVocationalTools = new WeakMap();
const isVocationalTool = (name) => name.startsWith('mcp__allrice__vocational_');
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
const unknownMemoryText =
  'Memory outcome is unknown. Do not retry. Check current entries in 员工记忆';
const unknownMemoryCandidate = Object.freeze({
  outcome: 'unknown',
  text: unknownMemoryText + '.',
});
const isUnknownMemoryResult = (result) =>
  result?.outcome !== 'result' && result?.outcome !== 'rejected';
const unknownMemoryReply = (result) =>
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

function readVocationalToolVersions(scope, session, toolSchemas) {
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

function readMemoryToolVersions(scope, session, toolSchemas, selected) {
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
// FileAttachmentRef values before the inbox is claimed.
function adoptedInput(message) {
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

const quotedMemoryVersion = 'allrice-native-employee-memory-v4';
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
  let group = [];
  let cleanMemoryTurn = true;
  let originalGroup;
  let latestGroup;
  for (const event of currentTurn) {
    if (event.type === 'step/start') {
      if (group.length) {
        originalGroup ??= group;
        latestGroup = group;
        group = [];
      }
    }
    if (
      event.type === 'user/message' &&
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
    if (event.type !== 'user/message' || !nativeOriginInput(event.data.source))
      continue;
    const occurrence = occurrences.get(event.data.id);
    const input = occurrence && adoptedInput(event.data);
    if (!input?.textOnly || group.length) cleanMemoryTurn = false;
    group.push(
      input
        ? {
            proof: { occurrence, sequence: event.seq, digest: input.digest },
            textOnly: input.textOnly,
            files: input.files,
            text: input.text,
          }
        : null,
    );
    if (occurrence) occurrences.delete(event.data.id);
  }
  if (occurrences.size) return empty;
  if (group.length) {
    originalGroup ??= group;
    latestGroup = group;
  }
  const first = originalGroup?.length === 1 ? originalGroup[0] : null;
  const originalHuman = first?.textOnly ? first.proof : null;
  const latest = latestGroup?.length === 1 ? latestGroup[0] : null;
  const vocationalFiles = latest?.files.length ? latest.files : null;
  return {
    ...empty,
    human: latest?.proof ?? null,
    memoryWriteText:
      cleanMemoryTurn && latest?.textOnly && originalHuman ? latest.text : null,
    vocationalFiles,
    originalHuman: latest?.textOnly === false ? null : originalHuman,
    firstMemoryAttempt:
      !vocationalFiles &&
      !!originalHuman &&
      originalGroup === latestGroup &&
      !currentTurn.some(
        ({ type }) =>
          type === 'assistant/message' || type === 'assistant/attempt',
      ),
  };
}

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
  const sourceKey = (sessionId, parentSessionId, principal, requestId) =>
    JSON.stringify([sessionId, parentSessionId, principal, requestId]);
  const pending = (agent) => [...agent.inbox.nextTurn, ...agent.inbox.nextStep];
  function messageKey(agent, message) {
    const { source } = message;
    const session = agent.session;
    if (
      source?.kind !== 'user' ||
      typeof source.rpcId !== 'string' ||
      source.principal?.kind !== 'allrice-d-entry'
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
      if (!parent || !scope.agents.isOwnedBy(session.id, parent))
        return undefined;
    }
    return sourceKey(
      session.id,
      parentSessionId,
      source.principal.scopeId,
      source.rpcId,
    );
  }
  const matches = (agent, message) =>
    sources.get(messageKey(agent, message)) ?? [];
  scope.on(
    'agent/inbox/inserted',
    ({ agent, message }) => {
      for (const observer of matches(agent, message)) {
        if (
          observer.existing.has(message.id) ||
          (observer.itemId && observer.itemId !== message.id) ||
          observer.turn !== undefined
        )
          continue;
        if (capture?.()) {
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
      for (const observer of matches(agent, message)) {
        if (observer.itemId !== message.id || observer.turn !== undefined)
          continue;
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
      (assembly, context, next) => {
        const agent = context.agent;
        if (
          capture() &&
          agent &&
          original(scope.agents.get(agent.session.id)) === original(agent)
        ) {
          const session = original(agent.session);
          const before = beforeMemoryAssembly.get(session);
          const tool = (id) => {
            const name = 'mcp__allrice__' + id;
            if (!assembly.tools.some((schema) => schema.name === name))
              return null;
            const definition = before?.tools[id];
            return currentMemoryTools(before) &&
              publishedMemoryTools.has(definition)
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
      // Account tool guards run first and can replace the prompt assembly
      // before continuing the waterfall. Only observe the surviving assembly.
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
    scope.on('tools/execute', async (exec, next) => {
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
                !teamReturnClaimAllowed(
                  session.id,
                  adopted.occurrence,
                  exec.name,
                )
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
        recordSkillResource?.(
          session,
          exec.callId,
          resourceReceipt.skillSource,
          [{ type: 'text', text: resourceReceipt.text }],
        );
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
    });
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
  const read = (value, request) => {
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
      typeof value.requestId !== 'string'
    )
      return notFound();
    const { id, sessionId, parentSessionId, scopeId, requestId } = value;
    const key = sourceKey(sessionId, parentSessionId, scopeId, requestId);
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
          existing,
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
      } = occurrence;
      if (parentSessionId !== undefined) return false;
      const group = sources.get(
        sourceKey(sessionId, parentSessionId, scopeId, requestId),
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

const SCIENCE_MP_PROXY_ENDPOINTS = new Set([
  'materials/summary',
  'materials/core',
  'materials/thermo',
]);

/**
 * Independent Guest-side single-use proof observer and optional tool bridge for
 * host-controlled Materials Project proxy calls (`POST /v1/science/materials-project/query`).
 * Completely decoupled from `web_search` / `DEEPSEEK_API_KEY`.
 */
export function observeScienceProxyCalls(
  scope,
  adapterId,
  lifetime,
  readOrigin,
  options = {},
) {
  const pending = new Map();
  const originUrl = options.origin;
  const capability = options.capability;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function call({ sessionId, callId, endpoint, query = {}, signal }) {
    if (!originUrl || !capability) {
      throw new Error('Materials Project host proxy is unavailable');
    }
    if (
      typeof endpoint !== 'string' ||
      !SCIENCE_MP_PROXY_ENDPOINTS.has(endpoint)
    ) {
      throw new Error('Unsupported Materials Project endpoint');
    }
    const originInfo = readOrigin(sessionId);
    if (!originInfo) {
      throw new Error(
        'Materials Project proxy requires an active root conversation turn',
      );
    }
    const active = signal
      ? globalThis.AbortSignal.any([lifetime, originInfo.signal, signal])
      : globalThis.AbortSignal.any([lifetime, originInfo.signal]);
    if (active.aborted) {
      throw new Error('Materials Project proxy request aborted');
    }
    const ALLOWED_QUERY_KEYS = new Set([
      'materialIds',
      'formula',
      'elements',
      'fields',
      'limit',
    ]);
    const MATERIAL_ID_PATTERN = /^mp-\d{1,10}$/;
    const ELEMENT_PATTERN = /^[A-Z][a-z]?$/;
    const FIELD_PATTERN = /^[a-z0-9_]{1,64}$/;
    const FORMULA_PATTERN = /^[A-Za-z0-9().,\-\s]{1,80}$/;
    const normalizedQuery = Object.create(null);
    if (query !== undefined) {
      if (!query || typeof query !== 'object' || Array.isArray(query)) {
        throw new Error(
          'Invalid Materials Project query: expected an object with optional selectors (materialIds, formula, elements, fields, limit).',
        );
      }
      for (const key of Object.getOwnPropertyNames(query)) {
        if (!ALLOWED_QUERY_KEYS.has(key)) {
          throw new Error(
            `Invalid Materials Project query parameter "${key}". Allowed parameters: endpoint, materialIds, formula, elements, fields, limit.`,
          );
        }
        const value = query[key];
        if (value === undefined) continue;
        if (key === 'materialIds' || key === 'elements' || key === 'fields') {
          if (value === null || (Array.isArray(value) && value.length === 0)) {
            continue;
          }
          const maxItems =
            key === 'materialIds' ? 20 : key === 'elements' ? 8 : 25;
          const pattern =
            key === 'materialIds'
              ? MATERIAL_ID_PATTERN
              : key === 'elements'
                ? ELEMENT_PATTERN
                : FIELD_PATTERN;
          const hint =
            key === 'materialIds'
              ? 'IDs matching /^mp-\\d{1,10}$/ (e.g. "mp-149")'
              : key === 'elements'
                ? 'element symbols matching /^[A-Z][a-z]?$/ (e.g. "Si", "Li", "O")'
                : 'snake_case field names matching /^[a-z0-9_]{1,64}$/ (e.g. "band_gap")';
          if (
            !Array.isArray(value) ||
            value.length > maxItems ||
            value.some(
              (item) => typeof item !== 'string' || !pattern.test(item),
            )
          ) {
            throw new Error(
              `Invalid Materials Project query parameter "${key}": expected 1 to ${maxItems} ${hint}.`,
            );
          }
          normalizedQuery[key] = value;
          continue;
        }
        if (key === 'formula') {
          if (
            value === null ||
            (typeof value === 'string' && value.trim().length === 0)
          ) {
            continue;
          }
          if (typeof value !== 'string' || !FORMULA_PATTERN.test(value)) {
            throw new Error(
              'Invalid Materials Project query parameter "formula": expected 1 to 80 ASCII formula characters matching /^[A-Za-z0-9().,\\-\\s]{1,80}$/ (e.g. "Si", "LiFePO4").',
            );
          }
          normalizedQuery[key] = value;
          continue;
        }
        if (key === 'limit') {
          if (value === null) continue;
          if (!Number.isSafeInteger(value) || value < 1 || value > 50) {
            throw new Error(
              'Invalid Materials Project query parameter "limit": expected an integer between 1 and 50.',
            );
          }
          normalizedQuery[key] = value;
        }
      }
    }
    if (
      !normalizedQuery.materialIds &&
      !normalizedQuery.formula &&
      !normalizedQuery.elements
    ) {
      throw new Error(
        'Invalid Materials Project query: provide at least one non-empty selector (materialIds, formula, or elements).',
      );
    }
    const ticket = randomUUID();
    const wirePayload = Object.assign(Object.create(null), normalizedQuery, {
      adapterId,
      sessionId,
      ticket,
      endpoint,
    });
    const body = JSON.stringify(wirePayload);
    if (body.includes(capability)) {
      throw new Error('Materials Project query contains a host credential');
    }
    if (Buffer.byteLength(body, 'utf8') > 8_192) {
      throw new Error('Materials Project query payload exceeds 8 KiB limit');
    }
    pending.set(ticket, {
      endpoint,
      sessionId,
      signal: active,
      expires: globalThis.performance.now() + 10_000,
      proof: {
        ...originInfo.proof,
        callId:
          typeof callId === 'string' && callId.trim()
            ? callId
            : `mp-proxy:${ticket}`,
        sessionId,
      },
    });
    try {
      const target = new URL('/v1/science/materials-project/query', originUrl);
      const response = await fetchImpl(target, {
        method: 'POST',
        signal: active,
        redirect: 'error',
        headers: {
          authorization: 'Bearer ' + capability,
          'content-type': 'application/json',
        },
        body,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const errorCode =
          payload?.error?.code ?? payload?.code ?? `HTTP_${response.status}`;
        const baseMessage =
          payload?.error?.message ??
          `Materials Project proxy failed (${errorCode})`;
        const fallbackHint =
          typeof payload?.error?.fallback?.hint === 'string' &&
          payload.error.fallback.hint.trim()
            ? payload.error.fallback.hint.trim()
            : '';
        const fallbackPaths = Array.isArray(payload?.error?.fallback?.volumes)
          ? payload.error.fallback.volumes
              .map((v) => v?.guestMount)
              .filter((p) => typeof p === 'string' && p.length > 0)
              .join(', ')
          : '';
        const message = [
          `[${errorCode}] ${baseMessage}`,
          fallbackHint,
          fallbackPaths ? `Offline volumes: ${fallbackPaths}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        const err = new Error(message);
        err.code = errorCode;
        err.status = response.status;
        if (payload?.error?.fallback) err.fallback = payload.error.fallback;
        throw err;
      }
      return payload;
    } finally {
      pending.delete(ticket);
    }
  }

  let disposeTool;
  let disposePromptFilter;
  let toolDefinition;
  if (
    options.enabled === true &&
    typeof scope?.tools?.register === 'function' &&
    originUrl &&
    capability
  ) {
    disposeTool = scope.tools.register({
      name: 'materials_project_query',
      description:
        'Query the host-proxied Materials Project API without exposing MP_API_KEY in the sandbox. Provide at least one non-empty selector (materialIds, formula, or elements); empty optional arrays/strings are omitted. When MP_API_KEY is unconfigured, returns offline COD/OQMD/Alexandria fallback guidance.',
      timeoutMs: 15_000,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint'],
        properties: {
          endpoint: {
            type: 'string',
            enum: [...SCIENCE_MP_PROXY_ENDPOINTS],
          },
          materialIds: {
            type: 'array',
            items: { type: 'string', pattern: '^mp-\\d{1,10}$' },
            maxItems: 20,
          },
          formula: {
            type: 'string',
            maxLength: 80,
            pattern: '^[A-Za-z0-9().,\\-\\s]{1,80}$',
          },
          elements: {
            type: 'array',
            items: { type: 'string', pattern: '^[A-Z][a-z]?$' },
            maxItems: 8,
          },
          fields: {
            type: 'array',
            items: { type: 'string', pattern: '^[a-z0-9_]{1,64}$' },
            maxItems: 25,
          },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_ctx, text) => [{ type: 'text', text }],
      },
      async execute(args, context) {
        const sessionId =
          context?.agent?.session?.id ?? context?.session?.id ?? '';
        const { endpoint, ...rest } = args ?? {};
        const result = await call({
          sessionId,
          callId: context?.callId,
          endpoint,
          query: rest,
          signal: context?.signal,
        });
        return JSON.stringify(result);
      },
    });
    toolDefinition =
      typeof scope.tools.get === 'function'
        ? scope.tools.get('materials_project_query')
        : undefined;
    if (typeof scope.on === 'function') {
      disposePromptFilter = scope.on(
        'system-prompt/assemble',
        async (_assembly, context, next) => {
          const prompt = await next();
          if (
            context.agent &&
            isNativeOrdinaryRoot(context.agent.session.header)
          )
            return prompt;
          return {
            ...prompt,
            tools: prompt.tools.filter(
              ({ name }) => name !== 'materials_project_query',
            ),
          };
        },
        { global: true, prepend: true },
      );
    }
  }

  function observe(wanted, request) {
    const entry = pending.get(wanted.ticket);
    const notFound = () => new globalThis.Response(null, { status: 404 });
    if (
      !entry ||
      entry.signal.aborted ||
      entry.expires < globalThis.performance.now() ||
      entry.sessionId !== wanted.sessionId ||
      entry.endpoint !== wanted.endpoint
    ) {
      return notFound();
    }
    pending.delete(wanted.ticket);
    const active = globalThis.AbortSignal.any([entry.signal, request.signal]);
    if (active.aborted) return notFound();
    let detach;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        const close = () => {
          controller.enqueue(encoder.encode('ended\n'));
          controller.close();
        };
        detach = () => active.removeEventListener('abort', close);
        active.addEventListener('abort', close, { once: true });
        controller.enqueue(encoder.encode(JSON.stringify(entry.proof) + '\n'));
      },
      cancel() {
        detach?.();
      },
    });
    return new globalThis.Response(body, {
      headers: {
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
      },
    });
  }

  return {
    observe,
    call,
    definition: toolDefinition,
    dispose() {
      pending.clear();
      if (typeof disposePromptFilter === 'function') disposePromptFilter();
      if (typeof disposeTool === 'function') disposeTool();
    },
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
    if (state.firstInput === 'prompt' || state.firstInput === 'schedule')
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
      if (!parent || !scope.agents.isOwnedBy(id, parent)) return;
      const team = scope.get?.('agentTeams')?.tryMembership(child);
      const teamMember =
        team?.role === 'teammate' && original(team.root) === parent;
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
  function sameNativeTeam(sender, receiver, from, to) {
    const lead = from?.child === sender ? from.parent : sender;
    if (
      (lead !== receiver && (to?.child !== receiver || to.parent !== lead)) ||
      root(sender.session) !== original(lead.session) ||
      root(receiver.session) !== original(lead.session)
    )
      return false;
    const teams = scope.get?.('agentTeams');
    const first = teams?.tryMembership(sender);
    const second = teams?.tryMembership(receiver);
    return (
      first?.role === (sender === lead ? 'lead' : 'teammate') &&
      second?.role === (receiver === lead ? 'lead' : 'teammate') &&
      original(first.root) === lead &&
      original(second.root) === lead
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
      if (!isNativeOrdinaryRoot(session.header)) return;
      const direct = nativePromptOccurrence(session, message, turn);
      // An undefined slot has seen no claim. Any competing input closes it.
      state.preStepPrompt = state.preStepPrompt === undefined ? direct : null;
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
        state.firstInput ??= direct === null ? 'delegated' : 'prompt';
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

  function antOrigin(id) {
    const agent = liveAgent(id);
    if (!agent || agent.status !== 'running') return null;
    const session = original(agent.session);
    const state = turns.get(session);
    const origin = currentOrigin(session);
    const [prompt] = origin?.prompts ?? [];
    const cursor = origin ? origin.root.seq - 1 : -1;
    if (
      !state ||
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
  function brandMediaOrigin(id, phase) {
    const agent = liveAgent(id);
    if (!agent || agent.status !== 'running') return null;
    const session = original(agent.session);
    const state = turns.get(session);
    if (
      !isNativeOrdinaryRoot(session.header) ||
      state?.firstInput !== 'prompt' ||
      state.brandMediaBlocked ||
      state.directClaims.size !== 1
    )
      return null;
    // rc.2 claims the inbox before prompt assembly. The durable message and
    // cursor become available only after assembly, before model dispatch.
    return phase === 'assembly' ? state.stop.signal : antOrigin(id);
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

function managedModelRoute(
  select,
  rules,
  fallback,
  session,
  isManagedSubagent,
) {
  return select(
    rules,
    {
      sessionId: session.id,
      parentSessionId:
        session.header.origin === 'subagent'
          ? (session.header.parentSession ?? null)
          : null,
      ...(session.header.origin === 'subagent' &&
        isManagedSubagent?.(session.id) && { accountSubagent: true }),
      attemptKind: 'assistant',
    },
    fallback,
  );
}

function accountModelOwner(select, rules, session, isManagedSubagent) {
  const child = session.header.origin === 'subagent';
  if (child && !isManagedSubagent?.(session.id)) return undefined;
  const pin = managedModelRoute(
    select,
    rules,
    { provider: '', model: '' },
    session,
    isManagedSubagent,
  );
  if (pin.provider) return undefined;
  return child ? session.header.parentSession : session.id;
}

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

export function managedModelRequest(
  select,
  rules,
  fallback,
  lifetime,
  readAccountModel,
  isManagedSubagent,
  withTurnDispatch,
) {
  async function configure(agent, signal, config, prepared) {
    const active =
      signal === lifetime
        ? signal
        : globalThis.AbortSignal.any([signal, lifetime]);
    active.throwIfAborted();
    const owner = accountModelOwner(
      select,
      rules,
      agent.session,
      isManagedSubagent,
    );
    const selected =
      prepared === undefined
        ? owner && (await readAccountModel?.(owner, active))
        : prepared;
    active.throwIfAborted();
    const route =
      selected ??
      managedModelRoute(
        select,
        rules,
        fallback,
        agent.session,
        isManagedSubagent,
      );
    // Controls chosen for an unrelated model are not portable.
    return config.provider === route.provider && config.model === route.model
      ? selected
        ? { ...config, ...selected }
        : config
      : route;
  }
  return async ({ agent, signal, turn, step }, next) => {
    const finish = (config, prepared) =>
      configure(agent, signal, config, prepared);
    return withTurnDispatch && isNativeOrdinaryRoot(agent.session.header)
      ? withTurnDispatch(
          agent,
          signal,
          next,
          finish,
          lifetime,
          Boolean(
            readAccountModel &&
            accountModelOwner(select, rules, agent.session, isManagedSubagent),
          ),
          { turn, step },
        )
      : finish(await next());
  };
}

// The managed adapter relays the Host terminal. Strip its transport evidence
// before DSH journals the failure, and accept it only after the stream joins.
export function managedModelRetryEvidence(attest) {
  return async function* (request, next) {
    let settle;
    for await (const frame of next()) {
      settle = undefined;
      if (frame.type === 'finish' && 'allriceNotDispatched' in frame) {
        const { allriceNotDispatched, ...terminal } = frame;
        if (allriceNotDispatched === true && terminal.reason.kind === 'error')
          settle = attest(request, terminal.reason.failure);
        yield terminal;
      } else yield frame;
    }
    settle?.();
  };
}

export function managedModelPrompt(
  select,
  rules,
  fallback,
  lifetime,
  readAccountModel,
  isManagedSubagent,
  withTurnPrep,
) {
  async function assemble(context, next, prepared) {
    const prompt = await next();
    const active = context.signal
      ? globalThis.AbortSignal.any([context.signal, lifetime])
      : lifetime;
    active.throwIfAborted();
    if (!context.agent) return prompt;
    const owner = accountModelOwner(
      select,
      rules,
      context.agent.session,
      isManagedSubagent,
    );
    const selected =
      prepared === undefined
        ? owner && (await readAccountModel?.(owner, active))
        : prepared;
    active.throwIfAborted();
    const route =
      selected ??
      managedModelRoute(
        select,
        rules,
        fallback,
        context.agent.session,
        isManagedSubagent,
      );
    return {
      ...prompt,
      variables: {
        ...prompt.variables,
        provider: route.provider,
        model: route.model,
      },
    };
  }
  return (_assembly, context, next) =>
    withTurnPrep &&
    context.agent &&
    isNativeOrdinaryRoot(context.agent.session.header)
      ? withTurnPrep(
          context,
          (prepared) => assemble(context, next, prepared),
          lifetime,
          Boolean(
            readAccountModel &&
            accountModelOwner(
              select,
              rules,
              context.agent.session,
              isManagedSubagent,
            ),
          ),
        )
      : assemble(context, next);
}

function mountWorkspacePermissions(ctx) {
  const { approval, permissionPresets, sandboxPolicy, sessions } = ctx;
  const catalog = permissionPresets.catalog();
  if (
    approval.config.policy !== 'never' ||
    sandboxPolicy.resolve().mode !== 'workspace-write' ||
    catalog.defaultPreset !== 'workspace-write' ||
    catalog.options.length !== 2 ||
    !['read-only', 'workspace-write'].every((mode) => {
      const preset = permissionPresets.resolve(mode);
      return preset.sandbox === mode && preset.approval === 'never';
    })
  )
    throw Error('Invalid managed workspace permission presets');

  // rc.2 restores the last per-session knob events ahead of deployment
  // defaults. Use its setter so existing sessions and forks keep their log.
  const pin = (session) => {
    const { mode } = sandboxPolicy.resolve({ session });
    permissionPresets.set(
      session,
      mode === 'read-only' ? 'read-only' : 'workspace-write',
    );
  };
  ctx.on('session/created', pin);
  for (const session of sessions.list()) pin(session);
}

export function apply(ctx, config) {
  return applyNativeWebOwner(ctx, config);
}

export function applyNativeWebOwner(
  ctx,
  config,
  registerManagedGatewayAdapter,
  managed,
) {
  const {
    artifactPath,
    nonce,
    baseUrl,
    workdir,
    deferWorkspace,
    commandMemoryPlugin,
    modelAdapter,
  } = config;
  mountWorkspacePermissions(ctx);
  const { fiber } = ctx;
  const providers = Object.entries(fiber.store ?? {}).map(
    ([name, provider]) => [name, provider.fiber, original(provider.value)],
  );
  const temporary = `${artifactPath}.${randomUUID()}.tmp`;
  const lifetime = new globalThis.AbortController();
  const { signal } = lifetime;
  const canceled = Error('Native auth publication canceled');
  let publicationStage = 'readiness';
  let publishing;
  let publicationFailure;
  let stagingCleanupFailure;
  let commandMemory;
  let workspace;
  let registeredModel;
  let modelFiber;
  let published = false;
  let retiring = false;
  const stop = () => {
    retiring = true;
    lifetime.abort(canceled);
    registeredModel?.dispose();
    registeredModel = undefined;
  };
  const sameConfig = (value) =>
    value?.artifactPath === artifactPath &&
    value?.nonce === nonce &&
    value?.baseUrl === baseUrl &&
    value?.workdir === workdir &&
    value?.deferWorkspace === deferWorkspace &&
    value?.commandMemoryPlugin === commandMemoryPlugin &&
    JSON.stringify(value?.modelAdapter) === JSON.stringify(modelAdapter);
  const entry = fiber.entry;
  const current = () =>
    !retiring &&
    fiber.uid !== null &&
    (!entry || sameConfig(entry.options.config)) &&
    (!commandMemory ||
      (original(ctx.get('subprocess')) === commandMemory.subprocess &&
        original(ctx.get('sandbox')) === commandMemory.sandbox)) &&
    (!registeredModel || original(ctx.get('llm')) === registeredModel.llm) &&
    providers.every(([name, provider, value]) => {
      const live = ctx.get(name);
      return provider.uid !== null && live != null && original(live) === value;
    });
  const observed = ctx.allricePrincipal.observeProfileGraph(ctx.clientModules, {
    current,
    defaultWorkspace: () =>
      workspace && {
        path: workspace.path,
        async ensure() {
          return (await ctx.workspaceRegistry.create(workdir)).id;
        },
      },
    publish() {
      return (publishing = publish().catch((error) => {
        if (error === canceled) return;
        publicationFailure = { error };
        throw error;
      }));
    },
    async retire() {
      stop();
      await publishing?.catch(() => {});
      const [modelCleanup] = await Promise.allSettled([
        Promise.resolve().then(() => modelFiber?.dispose()),
      ]);
      try {
        if (published) await rm(artifactPath, { force: true });
      } catch (error) {
        if (stagingCleanupFailure)
          throw new AggregateError(
            [stagingCleanupFailure.error, error],
            'Native auth cleanup failed',
          );
        throw error;
      }
      if (modelCleanup.status === 'rejected') throw modelCleanup.reason;
      if (stagingCleanupFailure) throw stagingCleanupFailure.error;
    },
  });
  const retire = () => {
    stop();
    return observed.close();
  };
  // An explicit caller can observe the generation's publication failure.
  // Successors wait for the real shared retirement and its cleanup failures.
  activeOwners.set(fiber.dispose, async () => {
    try {
      await retire();
    } catch (error) {
      if (publicationFailure && publicationFailure.error !== error)
        throw new AggregateError(
          [publicationFailure.error, error],
          'Native web owner retirement failed',
        );
      throw error;
    }
    if (publicationFailure) throw publicationFailure.error;
  });
  const retireMissingOwner = () => {
    if (!current()) void retire().catch(() => {});
  };
  // Cordis clears the actual uid or injection before its loading effect can
  // reach a disposer. That notification also fences existing scopes now.
  ctx.on('internal/plugin', retireMissingOwner);
  ctx.on('internal/service', retireMissingOwner);
  ctx.on('loader/partial-dispose', (changed) => {
    if (!entry || changed !== entry || sameConfig(entry.options.config)) return;
    void retire().catch(() => {});
  });
  ctx.effect(() => retire, 'allrice native profile and local auth lifetime');
  // Startup and this entry must settle before the launcher can call appReady.
  // The observer owns publication outside the Loader's apply task.
  void observed.ready.catch((error) => {
    if (!current()) return;
    publicationFailure ??= { error };
    void retire().catch(() => {});
    if (publishing) {
      // The rc.2 startup log exporter is removed before appReady. Write only
      // the bounded marker to the existing native job's stderr, after fencing.
      const code = publicationCodes.has(error?.code) ? error.code : 'FAILED';
      try {
        write(
          2,
          `Native web auth publication failed [${publicationStage}/${code}]\n`,
          () => {},
        );
      } catch {
        // A closed diagnostic sink cannot change the retirement result.
      }
    }
  });

  async function publish() {
    if (!(await waitWhileOwned(signal, (ready) => ctx.appReady.onReady(ready))))
      return;
    if (!current()) return;
    // rc.2 dispatches ready listeners synchronously. This continuation runs
    // after dispatch and lets the shared Loader settle its actual entries.
    if (
      !(await waitWhileOwned(signal, (settled, reject) => {
        void ctx.loader.await().then(settled, reject);
      }))
    )
      return;
    if (!current()) return;
    if (commandMemoryPlugin !== undefined) {
      // Resolve the active providers through Cordis's actual dependency
      // snapshot. A persistent profile can contribute other providers.
      const observed = ctx.inject(['subprocess', 'sandbox'], () => {});
      try {
        await observed;
        const runtime = observed.store?.subprocess;
        const confinement = observed.store?.sandbox;
        const subprocess = original(runtime?.value);
        const sandbox = original(confinement?.value);
        if (
          subprocess?.[commandMemoryReady] !== true ||
          !runtime?.fiber ||
          runtime.fiber.entry?.options?.name !== commandMemoryPlugin ||
          confinement?.fiber.parent.fiber !== runtime.fiber ||
          typeof sandbox?.confine !== 'function'
        )
          throw Error('Native command memory controls are unavailable');
        commandMemory = { subprocess, sandbox };
      } finally {
        await observed.dispose();
      }
    }
    if (!current()) return;
    if (modelAdapter !== undefined) {
      publicationStage = 'model';
      if (typeof registerManagedGatewayAdapter !== 'function')
        throw Error('Native managed model module is unavailable');
      if (!current()) return;
      const {
        id,
        origin,
        capability,
        provider,
        model,
        modelInfo,
        historicalModels,
        scoped,
      } = modelAdapter;
      if (!/^[a-f0-9]{64}$/.test(id))
        throw Error('Native managed model binding is invalid');
      modelFiber = ctx.inject(
        [
          'llm',
          'connection',
          'sessionController',
          'attachments',
          'agents',
          'sessions',
          'sessionQuery',
          'fs',
          'workingDirectory',
          'tools',
          ...(modelAdapter.webSearchEnabled ? ['web'] : []),
        ],
        async (scope) => {
          if (!current()) return;
          const modelCalls = new Map();
          const scheduleWrites = new Map();
          let writeCarrier;
          let streamOffer;
          // This listener runs in the same native owner as the call slot.
          // A Worker-side stream notification cannot attest a live attempt.
          const assistantOpenings = new WeakMap();
          const compactionOpenings = new WeakMap();
          scope.on(
            'session/event',
            (session, event) => {
              const native = original(session);
              if (event.type === 'compaction/start')
                compactionOpenings.set(native, {
                  id: event.data.compactionId,
                  turn: event.data.turn,
                  cursor: event.seq,
                });
              else if (
                event.type === 'compaction/end' ||
                event.type === 'session/end-seed'
              )
                compactionOpenings.delete(native);
            },
            { global: true },
          );
          scope.on(
            'agent/assistant-stream',
            ({ agent, frame }) => {
              const session = original(agent.session);
              const previous = assistantOpenings.get(session);
              const revision =
                frame.type === 'start' && frame.revision === 1
                  ? 0
                  : (previous?.revision ?? 0);
              const live =
                frame.revision === revision + 1 &&
                (frame.type === 'start' ||
                  (frame.type === 'chunk' &&
                    previous?.active?.id === frame.attemptId &&
                    previous.active.next === frame.index));
              assistantOpenings.set(session, {
                revision: frame.revision,
                active:
                  live &&
                  (frame.type === 'start'
                    ? {
                        id: frame.attemptId,
                        turn: frame.turn,
                        step: frame.step,
                        cursor: session.seq - 1,
                        next: 0,
                      }
                    : { ...previous.active, next: previous.active.next + 1 }),
              });
            },
            { global: true },
          );
          scope.on(
            'agent/disposed',
            ({ agent }) => {
              const session = original(agent.session);
              assistantOpenings.delete(session);
              compactionOpenings.delete(session);
            },
            { global: true },
          );
          const account = ctx.get('allriceAccountGuestReady');
          if (modelAdapter.managedStream && account?.recordManagedTurnFailure)
            scope.on(
              'llm/stream',
              managedModelRetryEvidence((request, failure) => {
                if (request.purpose || !request.sessionId || !request.signal)
                  return;
                const owned = modelCalls.get(
                  JSON.stringify([request.sessionId, 'assistant']),
                );
                const managed = owned?.managed;
                if (!managed || managed.invocation !== request.signal) return;
                return () => {
                  if (current() && !owned.signal.aborted)
                    account.recordManagedTurnFailure(
                      managed.agent,
                      managed.invocation,
                      managed.opening,
                      failure,
                    );
                };
              }),
              { global: true, prepend: true },
            );
          const delivery = observeNativeDeliveries(scope, {
            root: account?.deliveryRoot ?? workdir,
            lifetime: signal,
            current,
            unwrap: original,
          });
          const select = managed?.selectScopedModel;
          if (scoped && typeof select !== 'function')
            throw Error('Native managed model policy is unavailable');
          const promptFacts = observeNativePrompts(
            scope,
            signal,
            current,
            account?.recordSkillResource,
            account?.recordAccountToolDenial,
          );
          if (modelAdapter.vocationalTools?.length) {
            if (!account?.setVocationalTools)
              throw Error(
                'Native vocational account registration is unavailable',
              );
            const disposeVocational = await account.setVocationalTools(
              modelAdapter.vocationalTools,
              withVocationalToolPublication,
            );
            scope.on('dispose', disposeVocational);
          }
          if (modelAdapter.memoryTools !== undefined) {
            const definitions = installNativeMemoryTools(
              scope,
              modelAdapter.memoryTools,
            );
            account?.admitMemoryTools(definitions);
          }
          const delegations = observeDelegatedInputs(
            scope,
            promptFacts.claimed,
          );
          const removeAntProof = ctx
            .get('allriceAccountGuestReady')
            ?.setAntProof?.(
              delegations.antOrigin,
              delegations.antBusy,
              delegations.antChildren,
              delegations.drainAntChildren,
              delegations.brandMediaOrigin,
              delegations.toolTurn,
            );
          if (removeAntProof) scope.effect(() => removeAntProof);
          const openScienceProxy = observeScienceProxyCalls(
            scope,
            id,
            signal,
            delegations.searchOrigin,
            {
              origin,
              capability,
              enabled: modelAdapter.materialsScienceEnabled === true,
            },
          );
          if (openScienceProxy.definition) {
            account?.admitScienceProxyTool?.(openScienceProxy.definition);
          }
          scope.on('dispose', () => openScienceProxy.dispose());
          let openSearch;
          if (modelAdapter.webSearchEnabled) {
            const disposeSearch = await managed.applyManagedSearch(scope, {
              cliPath: modelAdapter.cliPath,
              origin,
              capability,
              adapterId: id,
              enabled: true,
            });
            scope.on('dispose', disposeSearch);
            openSearch = managed.observeManagedSearchCalls(
              scope,
              id,
              signal,
              delegations.searchOrigin,
              (agent, input) =>
                ctx
                  .get('allriceAccountGuestReady')
                  ?.brandMediaSearchGrant?.(agent, input),
            );
          }
          const terminalAttestations = createNativeRunTerminalAttestations(
            (session) => scope.sessions.flush(session),
          );
          const currentSession = (sessionId) =>
            original(scope.sessions.get(sessionId));
          if (account) {
            const stopDeferredCompaction = installDeferredAutomationCompaction(
              scope,
              delegations,
              compactionOpenings,
              signal,
              promptFacts.canCompactBeforeStep,
            );
            scope.effect(() => stopDeferredCompaction);
          }
          scope.on(
            'session/created',
            (session) => terminalAttestations.attach(original(session)),
            { global: true },
          );
          scope.on(
            'session/disposed',
            (session) => terminalAttestations.detach(original(session)),
            { global: true },
          );
          scope.on(
            'session/event',
            (subject, event) => {
              if (
                !current() ||
                (event.type !== 'turn/start' && event.type !== 'turn/end')
              )
                return;
              const session = original(subject);
              if (currentSession(session.id) === session)
                terminalAttestations.observe(session, event);
            },
            { global: true },
          );
          let readingSchedules = Promise.resolve();
          function readStoredScheduleCatalog(employeeId, active) {
            const read = readingSchedules.then(async () => {
              active.throwIfAborted();
              if (!current())
                throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
              try {
                return {
                  kind: 'snapshot',
                  document: await readNativeScheduleSnapshot(
                    workdir,
                    employeeId,
                    active,
                  ),
                };
              } catch (error) {
                if (error instanceof NativeScheduleSnapshotTooLarge)
                  return { kind: 'oversized' };
                throw error;
              }
            });
            readingSchedules = read.then(
              () => undefined,
              () => undefined,
            );
            return read;
          }
          const retiredWriteCarriers = new Set();
          scope.connection.fetch.register({
            // Native exact Fetch routes are delivered only to the authenticated
            // owner Peer. This path is consumed by the managed Host transport.
            path: '/api/allrice-managed-model/current',
            methods: ['POST'],
            requestBody: 'buffered',
            async fetch(request) {
              if (!current())
                return new globalThis.Response(null, { status: 404 });
              const opening = writeCarrier;
              const value = await request.json();
              if (
                value?.adapterId === id &&
                value.action === 'open-write-carrier' &&
                typeof value.carrier === 'string' &&
                /^[0-9a-f-]{36}$/.test(value.carrier)
              ) {
                if (request.signal.aborted)
                  return new globalThis.Response(null, { status: 404 });
                if (
                  (opening !== writeCarrier &&
                    value.carrier !== writeCarrier) ||
                  retiredWriteCarriers.has(value.carrier)
                )
                  return globalThis.Response.json(false);
                if (
                  writeCarrier !== value.carrier &&
                  (scheduleWrites.size ||
                    [...modelCalls.values()].some(
                      ({ firstWrite }) => firstWrite,
                    ))
                )
                  return globalThis.Response.json(false);
                let accepted;
                if (value.managed !== undefined) {
                  if (
                    value.managed?.adapterId !== id ||
                    value.managed?.carrier !== value.carrier ||
                    !modelAdapter.managedStream ||
                    !account?.acceptManagedCarrier ||
                    (writeCarrier === value.carrier &&
                      streamOffer !== value.managed.offer)
                  )
                    return globalThis.Response.json(false);
                  try {
                    accepted = account.acceptManagedCarrier(value.managed);
                  } catch {
                    return globalThis.Response.json(false);
                  }
                  if (!accepted) return globalThis.Response.json(false);
                } else {
                  if (writeCarrier === value.carrier && streamOffer)
                    return globalThis.Response.json(false);
                  account?.acceptManagedCarrier?.(undefined);
                }
                if (writeCarrier && writeCarrier !== value.carrier)
                  retiredWriteCarriers.add(writeCarrier);
                streamOffer = accepted?.offer;
                writeCarrier = value.carrier;
                return globalThis.Response.json(accepted ?? true);
              }
              if (
                value?.adapterId === id &&
                (value.action === 'begin-schedule-write' ||
                  value.action === 'finish-schedule-write') &&
                writeCarrier &&
                typeof value.sessionId === 'string' &&
                value.sessionId.length > 0 &&
                value.sessionId.length <= 256 &&
                typeof value.scheduleId === 'string' &&
                value.scheduleId.length > 0 &&
                value.scheduleId.length <= 256 &&
                typeof value.pin === 'string' &&
                /^[0-9a-f-]{36}$/.test(value.pin)
              ) {
                if (value.carrier !== writeCarrier)
                  return globalThis.Response.json(
                    value.action === 'finish-schedule-write',
                  );
                const key = JSON.stringify([value.sessionId, value.scheduleId]);
                const prior = scheduleWrites.get(key);
                if (value.action === 'begin-schedule-write') {
                  if (request.signal.aborted || (prior && prior !== value.pin))
                    return globalThis.Response.json(false);
                  scheduleWrites.set(key, value.pin);
                } else if (prior === value.pin) scheduleWrites.delete(key);
                return globalThis.Response.json(true);
              }
              if (
                value?.adapterId === id &&
                [
                  'delivery-pending',
                  'delivery-read',
                  'delivery-live',
                  'delivery-ack',
                  'delivery-reject',
                ].includes(value.action)
              )
                return delivery(value);
              if (
                value?.adapterId === id &&
                value.action === 'schedule-snapshot' &&
                typeof value.employeeId === 'string' &&
                value.employeeId.length === 36 &&
                Object.keys(value).length === 3
              ) {
                // Only the authenticated Worker owner can call this fixed
                // read. No caller-selected path or native mutation.
                const active = globalThis.AbortSignal.any([
                  request.signal,
                  signal,
                ]);
                const snapshot = await readStoredScheduleCatalog(
                  value.employeeId,
                  active,
                );
                active.throwIfAborted();
                if (!current())
                  return new globalThis.Response(null, { status: 404 });
                return globalThis.Response.json(snapshot, {
                  headers: { 'cache-control': 'no-store' },
                });
              }
              if (
                value?.adapterId === id &&
                value.action === 'read-root-wake' &&
                typeof value.sessionId === 'string' &&
                value.sessionId.length > 0 &&
                value.sessionId.length <= 256 &&
                Object.keys(value).length === 3
              )
                return globalThis.Response.json(
                  delegations.rootWake(value.sessionId),
                  { headers: { 'cache-control': 'no-store' } },
                );
              if (
                value?.adapterId === id &&
                value.action === 'observe-search-call' &&
                openSearch
              )
                return openSearch(value, request);
              if (
                value?.adapterId === id &&
                value.action === 'observe-science-proxy-call' &&
                openScienceProxy
              )
                return openScienceProxy.observe(value, request);
              if (
                value?.adapterId === id &&
                (value.action === 'observe-prompt' ||
                  value.action === 'prompt-outcome' ||
                  value.action === 'memory-call-result')
              )
                return promptFacts(value, request);
              if (
                value?.adapterId !== id ||
                typeof value?.sessionId !== 'string' ||
                !['assistant', 'compaction', 'session-title'].includes(
                  value.purpose,
                )
              )
                return new globalThis.Response(null, { status: 404 });
              if (value.action === 'read-retired-goal-terminal') {
                if (
                  !ctx.get('allriceAccountGuestReady') ||
                  !value.goal ||
                  value.purpose === 'session-title'
                )
                  return new globalThis.Response(null, { status: 404 });
                const persistence = scope.get('sessionPersistence');
                const end = await readPersistedRunTerminal(
                  persistence,
                  value,
                  globalThis.AbortSignal.any([request.signal, signal]),
                  value.goal.nativeTurnStartSequence,
                );
                return end &&
                  end.reason !== 'interrupted' &&
                  current() &&
                  original(scope.get('sessionPersistence')) ===
                    original(persistence)
                  ? globalThis.Response.json(end, {
                      headers: { 'cache-control': 'no-store' },
                    })
                  : new globalThis.Response(null, { status: 404 });
              }
              if (value.action === 'read-run-terminal') {
                const persistence = scope.get('sessionPersistence');
                const terminal = await terminalAttestations.read(
                  () => currentSession(value.sessionId),
                  persistence,
                  value,
                  globalThis.AbortSignal.any([request.signal, signal]),
                );
                return terminal &&
                  current() &&
                  terminalAttestations.hasCurrent(
                    value,
                    currentSession(value.sessionId),
                  ) &&
                  original(scope.get('sessionPersistence')) ===
                    original(persistence)
                  ? globalThis.Response.json(terminal, {
                      headers: { 'cache-control': 'no-store' },
                    })
                  : new globalThis.Response(null, { status: 404 });
              }
              const modelCallKey = JSON.stringify([
                value.sessionId,
                value.purpose,
              ]);
              const found = modelCalls.get(modelCallKey);
              if (
                (value.action === 'begin-first-write' ||
                  value.action === 'finish-first-write') &&
                (!writeCarrier ||
                  typeof value.pin !== 'string' ||
                  !/^[0-9a-f-]{36}$/.test(value.pin))
              )
                return new globalThis.Response(null, { status: 404 });
              if (value.action === 'finish-first-write') {
                if (value.carrier !== writeCarrier)
                  return globalThis.Response.json(true);
                if (
                  found &&
                  found.id === value.managedAttemptId &&
                  found.recipient === value.recipient
                ) {
                  // A timed-out acquisition may arrive after its cleanup.
                  found.finishedPins.add(value.pin);
                  if (found.firstWrite?.id === value.pin) {
                    const pin = found.firstWrite;
                    found.firstWrite = undefined;
                    if (found.retiring) modelCalls.delete(modelCallKey);
                    pin.releasePreference?.();
                    pin.done.resolve();
                  }
                }
                return globalThis.Response.json(true);
              }
              if (!found || found.signal.aborted)
                return new globalThis.Response(null, { status: 404 });
              const headers = { 'cache-control': 'no-store' };
              if (value.action === 'begin-first-write') {
                const session = original(found.session);
                const opening =
                  value.purpose === 'compaction'
                    ? compactionOpenings.get(session)
                    : assistantOpenings.get(session)?.active;
                if (
                  request.signal.aborted ||
                  value.carrier !== writeCarrier ||
                  value.purpose === 'session-title' ||
                  !opening ||
                  opening.id !== value.nativeAttemptId ||
                  opening.turn !== value.turn ||
                  opening.cursor !== value.cursor ||
                  currentSession(value.sessionId) !== session ||
                  value.managedAttemptId !== found.id ||
                  value.recipient !== found.recipient ||
                  found.retiring ||
                  found.firstWrite ||
                  found.finishedPins.has(value.pin)
                )
                  return new globalThis.Response(null, { status: 404 });
                // Native cancellation retires this slot only after this
                // exact writer has joined its socket receipt.
                let releasePreference;
                if (value.teamPreference !== undefined) {
                  const { rootSessionId, grantEpoch, revision, legacy } =
                    value.teamPreference ?? {};
                  if (
                    typeof rootSessionId !== 'string' ||
                    typeof grantEpoch !== 'string' ||
                    typeof revision !== 'number' ||
                    !Number.isSafeInteger(revision) ||
                    typeof legacy !== 'boolean'
                  )
                    return new globalThis.Response(null, { status: 404 });
                  releasePreference = account?.pinTeamWritePreference?.(
                    rootSessionId,
                    grantEpoch,
                    revision,
                    legacy,
                  );
                  if (releasePreference === null)
                    return globalThis.Response.json('busy', { headers });
                  if (!releasePreference)
                    return new globalThis.Response(null, { status: 404 });
                }
                found.firstWrite = {
                  id: value.pin,
                  done: Promise.withResolvers(),
                  releasePreference,
                };
                return globalThis.Response.json(true, { headers });
              }
              if (value.action === undefined) {
                const origin = await observePromptOrigins(
                  scope,
                  found.session,
                  value.cursor,
                  value.turn,
                  value.purpose,
                  delegations,
                  globalThis.AbortSignal.any([found.signal, request.signal]),
                  promptFacts.canCompactBeforeStep,
                );
                if (
                  !origin ||
                  !current() ||
                  found.signal.aborted ||
                  modelCalls.get(modelCallKey) !== found ||
                  currentSession(value.sessionId) !== original(found.session)
                )
                  return new globalThis.Response(null, { status: 404 });
                const inherited = new Set(
                  origin.inherited.map((prompt) => JSON.stringify(prompt)),
                );
                const vocationalClaim = promptFacts.vocationalClaim(
                  found.session,
                  origin,
                );
                return globalThis.Response.json(
                  {
                    id: found.id,
                    recipient: found.recipient,
                    ...(value.firstWriteFence === true && {
                      firstWriteFence: true,
                    }),
                    rootSessionId: origin.rootSessionId,
                    sourceTurn: origin.turn,
                    prompts: origin.prompts,
                    ...(origin.scheduled && { scheduled: origin.scheduled }),
                    ...(origin.goal && { goal: origin.goal }),
                    ...(origin.subagentGrantEpoch && {
                      subagentGrantEpoch: origin.subagentGrantEpoch,
                    }),
                    delegated: origin.delegated,
                    ...(origin.teamRelay &&
                      origin.rootSessionId === found.session.id && {
                        teamRootRelay: true,
                      }),
                    ...(origin.rootSessionId !== found.session.id &&
                      (origin.teamRelay ||
                        delegations.isTeamChild(found.session.id)) && {
                        teamChild: true,
                      }),
                    observation: origin.request && {
                      request: origin.request.request,
                      ...promptFacts.attest(
                        found.session,
                        value.nativeAttemptId,
                        value.cursor,
                        value.turn,
                        origin.request.human,
                        origin.request.memoryWriteText,
                      ),
                      firstMemoryAttempt:
                        origin.request.firstMemoryAttempt === true,
                      originalHuman: origin.request.originalHuman ?? null,
                      ...(origin.request.vocationalFiles && {
                        vocationalFiles: true,
                      }),
                      memoryToolVersions: origin.request.vocationalFiles
                        ? null
                        : promptFacts.memoryToolVersions(
                            found.session,
                            value.nativeAttemptId,
                            origin.request.toolSchemas,
                          ),
                      ...(modelAdapter.vocationalTools?.length &&
                        vocationalClaim && {
                          vocationalToolVersions:
                            vocationalClaim === 'team-return'
                              ? promptFacts.returnVocationalTools(
                                  found.session,
                                  value.nativeAttemptId,
                                )
                              : readVocationalToolVersions(
                                  scope,
                                  found.session,
                                  origin.request.toolSchemas,
                                ),
                        }),
                    },
                    inheritedPromptIndexes: origin.prompts.flatMap(
                      (prompt, index) =>
                        inherited.has(JSON.stringify(prompt)) ? [index] : [],
                    ),
                  },
                  { headers },
                );
              }
              if (
                value.action === 'read-adopted-vocational-files' &&
                value.purpose === 'assistant'
              ) {
                if (
                  value.recipient !== found.recipient ||
                  !['all', 'document', 'csv'].includes(value.fileScope) ||
                  !ctx.get('allriceAccountGuestReady')
                )
                  return new globalThis.Response(null, { status: 404 });
                const active = globalThis.AbortSignal.any([
                  found.signal,
                  request.signal,
                  signal,
                ]);
                const origin = await observePromptOrigins(
                  scope,
                  found.session,
                  value.cursor,
                  value.turn,
                  value.purpose,
                  delegations,
                  active,
                );
                const human = origin?.request?.human;
                const refs = origin?.request?.vocationalFiles;
                if (
                  !refs ||
                  !human ||
                  !current() ||
                  ctx
                    .get('allriceAccountGuestReady')
                    ?.allowsVocationalClaim?.(found.session.id) === false ||
                  promptFacts.attest(
                    found.session,
                    value.nativeAttemptId,
                    value.cursor,
                    value.turn,
                    human,
                  ).proofState !== 'adopted' ||
                  !isDeepStrictEqual(human.occurrence, value.occurrence)
                )
                  return new globalThis.Response(null, { status: 404 });
                const files = [];
                const seen = new Set();
                const maximumBytes = 20 * 1024 * 1024;
                let remaining = maximumBytes;
                for (const ref of refs) {
                  const suffix = ref.name.toLowerCase().split('.').at(-1);
                  if (
                    (value.fileScope === 'csv' && suffix !== 'csv') ||
                    (value.fileScope === 'document' &&
                      ![
                        'csv',
                        'tsv',
                        'json',
                        'txt',
                        'md',
                        'yaml',
                        'yml',
                        'pdf',
                        'docx',
                        'xlsx',
                        'pptx',
                      ].includes(suffix)) ||
                    ref.name.length > 124 ||
                    ref.bytes > remaining ||
                    seen.has(ref.attachmentId) ||
                    files.length === 16
                  )
                    continue;
                  seen.add(ref.attachmentId);
                  remaining -= ref.bytes;
                  let bytes = 0;
                  const chunks = [];
                  for await (const chunk of scope.attachments.readFileStream(
                    ref,
                    active,
                  )) {
                    active.throwIfAborted();
                    bytes += chunk.byteLength;
                    if (bytes > ref.bytes)
                      return new globalThis.Response(null, { status: 404 });
                    chunks.push(chunk);
                  }
                  const data = Buffer.concat(chunks);
                  if (
                    data.byteLength !== ref.bytes ||
                    'sha256:' +
                      createHash('sha256').update(data).digest('hex') !==
                      ref.attachmentId
                  )
                    return new globalThis.Response(null, { status: 404 });
                  files.push({
                    name: ref.name,
                    checksum: ref.attachmentId,
                    data: data.toString('base64'),
                  });
                }
                active.throwIfAborted();
                return current()
                  ? globalThis.Response.json(files, { headers })
                  : new globalThis.Response(null, { status: 404 });
              }
              if (
                value.action !== 'read-image' ||
                (value.purpose !== 'assistant' && value.attemptId !== found.id)
              )
                return new globalThis.Response(null, { status: 404 });
              const image = await readManagedImage(
                scope,
                request,
                value,
                found,
              );
              return image
                ? globalThis.Response.json(image, { headers })
                : new globalThis.Response(null, { status: 404 });
            },
          });
          async function resolveCallReference(
            selection,
            active,
            purpose,
            invocation,
            reasoningEffort,
          ) {
            const key = JSON.stringify([
              selection.sessionId,
              purpose ?? 'assistant',
            ]);
            if (modelCalls.has(key))
              throw Error('Concurrent native model ownership is ambiguous');
            const session = scope.sessions.get(selection.sessionId);
            if (!session) throw Error('Native model session is unavailable');
            const owned = {
              id: randomUUID(),
              recipient: randomBytes(32).toString('base64url'),
              session,
              signal: active,
              finishedPins: new Set(),
            };
            modelCalls.set(key, owned);
            const release = () => {
              active.removeEventListener('abort', release);
              owned.retiring = true;
              if (owned.firstWrite) return owned.firstWrite.done.promise;
              if (modelCalls.get(key) === owned) modelCalls.delete(key);
            };
            active.addEventListener('abort', release, { once: true });
            try {
              active.throwIfAborted();
              const carrier = writeCarrier;
              const offer = streamOffer;
              const agent = !purpose && scope.agents.get(selection.sessionId);
              const opening =
                agent && assistantOpenings.get(original(session))?.active;
              const recordMaterialDisclosure = ({
                materialHistory,
                liveLoginIds,
              }) => {
                if (
                  opening !== assistantOpenings.get(original(session))?.active
                )
                  return;
                account?.recordModelDisclosure?.(
                  selection.sessionId,
                  { materialHistory },
                  'assistant',
                  opening || undefined,
                  materialHistory.length ? liveLoginIds : undefined,
                );
              };
              if (
                modelAdapter.managedStream &&
                !purpose &&
                !selection.teamGrantEpoch &&
                !selection.teamHistorySubjects &&
                !selection.teamHistoryReturns &&
                !selection.returnFileProofIds &&
                !selection.brandMediaGrant &&
                !selection.brandMediaHistory
              ) {
                // Every native opening consumes its own dispatch. The adopted
                // human receipt stays fixed through later steps of that turn.
                const managed =
                  agent &&
                  account?.takeManagedTurnReceipt?.(
                    agent,
                    invocation,
                    opening,
                    {
                      provider: selection.provider,
                      model: selection.model,
                      reasoningEffort,
                    },
                  );
                if (managed) {
                  const { locator, modelChoice } = managed;
                  if (!carrier || !offer)
                    throw Error('Native managed stream carrier is unavailable');
                  const request = Buffer.from(
                    JSON.stringify({
                      ...selection,
                      adapterId: id,
                      recipient: owned.recipient,
                      offer,
                      locator,
                      modelChoice,
                    }),
                  );
                  if (request.byteLength > 1536)
                    throw Error(
                      'Native managed stream selection exceeds limit',
                    );
                  owned.managed = { agent, invocation, opening };
                  account?.recordModelDisclosure?.(
                    selection.sessionId,
                    selection,
                    'assistant',
                    opening,
                  );
                  return {
                    managedSelection: request.toString('base64url'),
                    recordMaterialDisclosure,
                    release,
                  };
                }
              }
              if (agent) account?.assertManagedRetryRoute?.(agent);
              const endpoint = new URL(
                purpose ? '/v1/reference/' + purpose : '/v1/reference',
                origin,
              );
              const response = await globalThis.fetch(endpoint, {
                method: 'POST',
                redirect: 'error',
                signal: active,
                headers: {
                  authorization: 'Bearer ' + capability,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  ...selection,
                  adapterId: id,
                  recipient: owned.recipient,
                }),
              });
              if (!response.ok) {
                await response.body?.cancel();
                throw Error(
                  selection.subagentGrantEpoch
                    ? 'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED'
                    : 'Native managed model call was denied',
                );
              }
              const { reference } = await response.json();
              active.throwIfAborted();
              const liveLogins = response.headers.get(
                'x-allrice-live-disclosure-logins',
              );
              const admittedReturn = response.headers.get(
                'x-allrice-team-return-disclosure',
              );
              let disclosure = selection;
              if (admittedReturn !== null) {
                const { teamEpoch, ...report } = JSON.parse(admittedReturn);
                disclosure = {
                  ...selection,
                  teamGrantEpoch: teamEpoch,
                  teamHistoryReturns: [
                    ...(selection.teamHistoryReturns ?? []),
                    report,
                  ],
                };
              }
              account?.recordModelDisclosure?.(
                selection.sessionId,
                disclosure,
                purpose ?? 'assistant',
                opening || undefined,
                liveLogins === null ? undefined : JSON.parse(liveLogins),
              );
              return {
                reference,
                recipient: owned.recipient,
                recordMaterialDisclosure,
                release,
              };
            } catch (error) {
              await release();
              throw error;
            }
          }
          const groups = new Map([[provider, [{ model, modelInfo }]]]);
          for (const definition of scoped?.models ?? []) {
            const models = groups.get(definition.provider) ?? [];
            if (models.some(({ model }) => model === definition.model))
              throw Error('Duplicate native managed model');
            models.push(definition);
            groups.set(definition.provider, models);
          }
          const history = new Map();
          for (const info of historicalModels ?? []) {
            const models = history.get(info.provider) ?? [];
            models.push(info);
            history.set(info.provider, models);
            // An adapter with no selectable models can resolve persisted
            // metadata. Its stream boundary still rejects every request.
            if (!groups.has(info.provider)) groups.set(info.provider, []);
          }
          const disposers = [];
          registeredModel = {
            dispose: () => {
              for (const dispose of disposers.reverse()) dispose();
            },
            llm: original(scope.llm),
            id,
          };
          for (const [provider, models] of groups) {
            const retained = history.get(provider);
            const metadata = models[0]?.modelInfo ?? retained?.[0];
            if (!metadata) throw Error('Native managed model metadata missing');
            disposers.push(
              registerManagedGatewayAdapter(scope.llm, {
                origin,
                capability,
                route: {
                  provider,
                  model: models[0]?.model ?? metadata.id,
                  modelInfo: metadata,
                  ...(scoped || !models.length ? { models } : {}),
                  ...(retained && { historicalModels: retained }),
                  lifetime: signal,
                  resolveCallReference,
                  prepareSkillHistory:
                    account?.prepareSkillHistory &&
                    ((request, active) =>
                      account.prepareSkillHistory(request, active, () =>
                        readSkillInputAdmission(
                          scope,
                          currentSession(request.sessionId),
                          request,
                          delegations,
                          active,
                          promptFacts.canCompactBeforeStep,
                        ),
                      )),
                  observeSkillLoadContext: account?.observeSkillLoadContext,
                  ...(modelAdapter.managedStream &&
                  account?.takeManagedTurnReceipt
                    ? { managedStream: true }
                    : {}),
                  prepareAccountModelHistory:
                    account?.prepareAccountModelHistory &&
                    ((request) =>
                      account.prepareAccountModelHistory(
                        request,
                        !request.purpose && request.sessionId
                          ? delegations.automationInput(request.sessionId)
                          : undefined,
                        request.signal
                          ? globalThis.AbortSignal.any([request.signal, signal])
                          : signal,
                        !request.purpose && request.sessionId
                          ? delegations.personalMemoryInput(request.sessionId)
                          : undefined,
                      )),
                  prepareTeamModelRequest: account?.prepareTeamModelRequest
                    ? async (request) => {
                        const active = request.signal
                          ? globalThis.AbortSignal.any([request.signal, signal])
                          : signal;
                        const session = currentSession(request.sessionId);
                        const turn = session && delegations.turn(session);
                        const readVocational =
                          !request.purpose &&
                          !!session &&
                          turn != null &&
                          request.tools?.some(({ name }) =>
                            isVocationalTool(name),
                          );
                        const readSubagent =
                          account.subagentChildEpoch &&
                          !!session &&
                          turn != null &&
                          request.purpose !== 'session-title';
                        const adopted =
                          (readVocational || readSubagent) &&
                          (await observePromptOrigins(
                            scope,
                            session,
                            session.seq - 1,
                            turn,
                            request.purpose ?? 'assistant',
                            delegations,
                            active,
                            promptFacts.canCompactBeforeStep,
                          ));
                        const vocationalClaim =
                          !!readVocational &&
                          promptFacts.vocationalClaim(session, adopted);
                        const projected =
                          (await account.prepareVocationalModelRequest?.(
                            request,
                            vocationalClaim,
                            active,
                          )) ?? request;
                        const team = (await account.prepareTeamModelRequest(
                          projected,
                          async (sessionId, proofSignal) => {
                            if (delegations.isTeamChild(sessionId)) return true;
                            const session = scope.sessions.get(sessionId);
                            const turn = session
                              ? delegations.turn(session)
                              : null;
                            if (!session || turn === null) return false;
                            const origin = await observePromptOrigins(
                              scope,
                              session,
                              session.seq - 1,
                              turn,
                              'compaction',
                              delegations,
                              proofSignal,
                              promptFacts.canCompactBeforeStep,
                            );
                            return origin?.teamRelay === true;
                          },
                          readSubagent
                            ? {
                                epoch:
                                  adopted?.subagentGrantEpoch ??
                                  account.subagentChildEpoch(session.id),
                                tools:
                                  !!adopted &&
                                  !adopted.scheduled?.length &&
                                  !adopted.goal &&
                                  !adopted.teamRelay &&
                                  (!adopted.delegated ||
                                    !!adopted.subagentGrantEpoch),
                              }
                            : undefined,
                          {
                            personalMemoryInput:
                              !request.purpose && request.sessionId
                                ? delegations.personalMemoryInput(
                                    request.sessionId,
                                  )
                                : undefined,
                            automationInputId:
                              !request.purpose && request.sessionId
                                ? delegations.automationInput(request.sessionId)
                                : undefined,
                            signal: active,
                          },
                        )) ?? { request: projected };
                        if (vocationalClaim !== 'team-return') return team;
                        if (!team.finalize) {
                          promptFacts.recordVocationalDispatch(
                            session,
                            team.request.tools,
                          );
                          return team;
                        }
                        return {
                          ...team,
                          finalize(outgoing) {
                            const final = team.finalize(outgoing);
                            promptFacts.recordVocationalDispatch(
                              session,
                              (final?.request ?? outgoing).tools,
                            );
                            return final;
                          },
                        };
                      }
                    : undefined,
                },
              }),
            );
            const actual = await scope.llm.listModels(provider);
            if (
              actual.length !== models.length ||
              !models.every(({ model }) =>
                actual.some(({ id }) => id === model),
              )
            )
              throw Error('Native managed model was not registered');
          }
          if (scoped) {
            const outer = { global: true, prepend: true };
            disposers.push(
              scope.on(
                'system-prompt/assemble',
                managedModelPrompt(
                  select,
                  scoped.rules,
                  { provider, model },
                  signal,
                  managed?.readAccountModel,
                  account?.subagentChildEpoch,
                  account?.withTurnPrep,
                ),
                outer,
              ),
              scope.on(
                'agent/request',
                managedModelRequest(
                  select,
                  scoped.rules,
                  { provider, model },
                  signal,
                  managed?.readAccountModel,
                  account?.subagentChildEpoch,
                  account?.withTurnDispatch,
                ),
                outer,
              ),
            );
          }
          const pinDefault = modelInfo.reasoning?.defaultEffort !== undefined;
          if (!scoped && (pinDefault || account?.withTurnPrep)) {
            // A retained session can propose its previous route. Use the
            // current Host route for new requests, preserving explicit effort
            // choices on that route and leaving the journal intact.
            const outer = { global: true, prepend: true };
            disposers.push(
              scope.on(
                'system-prompt/assemble',
                (_assembly, context, next) => {
                  const assemble = async () => {
                    const prompt = await next();
                    signal.throwIfAborted();
                    return pinDefault
                      ? {
                          ...prompt,
                          variables: { ...prompt.variables, provider, model },
                        }
                      : prompt;
                  };
                  return account?.withTurnPrep &&
                    context.agent &&
                    isNativeOrdinaryRoot(context.agent.session.header)
                    ? account.withTurnPrep(context, assemble, signal)
                    : assemble();
                },
                outer,
              ),
              scope.on(
                'agent/request',
                async (request, next) => {
                  const configure = (config) => {
                    request.signal.throwIfAborted();
                    signal.throwIfAborted();
                    if (
                      !pinDefault ||
                      (config.provider === provider && config.model === model)
                    )
                      return config;
                    return {
                      ...config,
                      provider,
                      model,
                      reasoningEffort: undefined,
                    };
                  };
                  return account?.withTurnDispatch &&
                    isNativeOrdinaryRoot(request.agent.session.header)
                    ? account.withTurnDispatch(
                        request.agent,
                        request.signal,
                        next,
                        configure,
                        signal,
                        undefined,
                        { turn: request.turn, step: request.step },
                      )
                    : configure(await next());
                },
                outer,
              ),
            );
          }
          // Compute this from the route actually installed above, on the
          // same native owner that publishes the authenticated adapter ID.
          registeredModel.rootModelRouting =
            managed?.accountRootModelRoutingProof?.(
              modelAdapter,
              Boolean(scoped && managed.readAccountModel),
            );
        },
      );
      if (
        !(await waitWhileOwned(signal, (ready, reject) => {
          void Promise.resolve(modelFiber).then(ready, reject);
        }))
      )
        return;
      if (!registeredModel)
        throw Error('Native managed model was not installed');
    }
    if (!current()) return;
    if (!deferWorkspace) {
      publicationStage = 'workspace';
      workspace = await ctx.workspaceRegistry.create(workdir);
      // Repair native workspace membership for retained session headers.
      const accounted = new Set(workspace.sessionIds);
      for (const { header } of await ctx.sessionPersistence.list({ signal })) {
        if (!current()) return;
        if (
          (header.cwd === workdir || header.cwd === workspace.path) &&
          !accounted.has(header.id)
        )
          await workspace.attachSession(header.id);
      }
    }
    if (!current()) return;
    if (modelAdapter !== undefined) {
      // A retained profile can have overdue work. Only the native scheduler
      // delivers it, after the managed adapter, route and session hooks exist.
      ctx.provide('allriceManagedScheduleReady', true);
      await ctx.loader.await();
      if (!ctx.get('schedule')) throw Error('Native schedule did not start');
    }
    if (!current()) return;
    publicationStage = 'mux';
    await confirmGatewayMux(ctx.webServer, baseUrl, signal);
    if (!current()) return;
    publicationStage = 'artifact';
    await mkdir(dirname(artifactPath), { recursive: true, mode: 0o700 });
    if (!current()) return;
    let primary;
    try {
      await writeFile(
        temporary,
        JSON.stringify({
          v: 1,
          nonce,
          modelAdapterId: registeredModel?.id,
          rootModelRouting: registeredModel?.rootModelRouting,
          authenticatedUrl: ctx.connection.authenticatedUrl(baseUrl),
        }),
        { flag: 'wx', mode: 0o600 },
      );
      // The last generation check and same-directory publication have one
      // ordering with Cordis disposal, even if staging the nonce took time.
      if (current()) {
        renameSync(temporary, artifactPath);
        published = true;
        return;
      }
    } catch (error) {
      primary = { error };
    }
    try {
      await rm(temporary, { force: true });
    } catch (error) {
      const failure = primary
        ? new AggregateError(
            [primary.error, error],
            'Native auth staging failed',
          )
        : error;
      stagingCleanupFailure = { error: failure };
      throw failure;
    }
    if (primary) throw primary.error;
  }
}
