import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  canonicalRuntimeBridgeJson,
  mcpConnectionUnavailableReceipt,
} from '@allrice/contracts/native-runtime';
import {
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import {
  applicationCancelLabel,
  applicationConnectedLabel,
  applicationConnectionInstruction,
} from './allrice-dsh-waits.mjs';

const legacyCatalogHeading = 'Frozen, explicitly granted MCP tool catalog (';
const recordType = 'plugin:allrice/legacy-mcp-dispatch';
const metadataActions = new Set(['connect', 'describe', 'list', 'status']);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const unknownSource = Object.freeze({ kind: 'unknown' });
const maxIds = 128;
const maxPins = 512;
const definitiveRefusals = new Set([
  'MCP_APPROVAL_REJECTED',
  'MCP_APPROVAL_STALE',
]);

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function limitedPins(...groups) {
  const pins = new Map();
  for (const group of groups)
    for (const pin of group) pins.set(JSON.stringify(pin), pin);
  return pins.size > maxPins ? [unknownSource] : [...pins.values()];
}

function fingerprint(value) {
  return createHash('sha256')
    .update(canonicalRuntimeBridgeJson(value))
    .digest('hex');
}

function describeTool({ name, description, inputSchema, risk }) {
  return { name, description, inputSchema, risk };
}

function toolPin(id, tool) {
  const { name, description, inputSchema, risk } = describeTool(tool);
  if (
    !uuid.test(id ?? '') ||
    typeof name !== 'string' ||
    typeof description !== 'string' ||
    typeof risk !== 'string'
  )
    return unknownSource;
  const schemaDigest = inputSchema
    ? `sha256:${fingerprint(inputSchema)}`
    : tool.schemaDigest;
  return /^sha256:[a-f\d]{64}$/.test(schemaDigest)
    ? {
        kind: 'tool',
        id,
        digest: fingerprint({ name, description, schemaDigest, risk }),
      }
    : unknownSource;
}

export function readMcpCatalogText(text) {
  if (!text || !text.includes(legacyCatalogHeading)) return { text, tools: [] };
  const sections = text.split('\n\n');
  const tools = [];
  for (let start = 0; start < sections.length; start++) {
    if (!sections[start].startsWith(legacyCatalogHeading)) continue;
    let end = start + 1;
    if (
      sections[end]?.startsWith(
        'This complete directory omits parameter schemas.',
      )
    ) {
      if (!sections[end + 1]?.startsWith('Schema lookup is parent-only.'))
        throw Error('MCP_MODEL_HISTORY_UNAVAILABLE');
      end += 2;
    }
    const payload = sections[end]?.match(/^\[\{.+\}\]/)?.[0];
    const catalog = parsed(payload);
    if (!Array.isArray(catalog)) throw Error('MCP_MODEL_HISTORY_UNAVAILABLE');
    tools.push(...catalog);
    const remainder = sections[end].slice(payload.length);
    sections.splice(start, end - start + 1, ...(remainder ? [remainder] : []));
    if (!remainder) start--;
  }
  return { text: sections.join('\n\n'), tools };
}

function connectionPin(connection) {
  if (!uuid.test(connection?.id ?? '')) return unknownSource;
  const { id, name, endpoint } = connection;
  return typeof name === 'string' && typeof endpoint === 'string'
    ? { kind: 'connection', id, digest: fingerprint({ name, endpoint }) }
    : { kind: 'connection', id };
}

function decision(value) {
  if (value?.pending === true) return { pending: true };
  if (!Array.isArray(value?.answers)) return undefined;
  const answers = value.answers.map((item) => ({
    selected: Array.isArray(item?.selected)
      ? item.selected.filter((option) =>
          // r1-exempt(own-text): exact choices emitted by the native application connection card.
          [applicationCancelLabel, applicationConnectedLabel].includes(option),
        )
      : [],
  }));
  return { answers };
}

function readCalls(message, toolName, calls, pins = []) {
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue;
    const args = parsed(block.arguments);
    const action = args?.action ?? (args?.tool ? 'operation' : undefined);
    calls.set(block.id, {
      owner: message,
      action:
        block.name === toolName
          ? metadataActions.has(action) || action === 'operation'
            ? action
            : 'invalid'
          : undefined,
      args,
      pins,
    });
  }
}

function directResult(message, { action, args }) {
  const [block, extra] = message.content;
  const value =
    !extra && block?.type === 'text' ? parsed(block.text) : undefined;
  if (message.isError && value?.source !== 'remote_mcp') {
    const pin = connectionPin({ id: args?.connectionId });
    return { action: 'error', pins: pin.kind === 'connection' ? [pin] : [] };
  }
  if (
    action === 'operation' &&
    value?.source === 'remote_mcp' &&
    uuid.test(value.operationId ?? '')
  )
    return {
      action,
      value,
      pins: [{ kind: 'operation', id: value.operationId }],
    };
  if (action === 'describe' && uuid.test(value?.tool?.connectionId ?? ''))
    return {
      action,
      value,
      pins: [toolPin(value.tool.connectionId, value.tool)],
    };
  if (action === 'connect' || action === 'status') {
    const unavailable = mcpConnectionUnavailableReceipt(
      value?.connectionUnavailable,
    );
    if (unavailable)
      return { action: 'unavailable', value: unavailable, pins: [] };
    const connection = value?.connection;
    if (uuid.test(connection?.id ?? '')) {
      const legacy = mcpConnectionUnavailableReceipt(
        connection.disconnected === true
          ? 'disconnected'
          : connection.enabled === false
            ? 'disabled'
            : undefined,
      );
      // Older turns could see the original connection fields. Keep that source
      // for their derived text even though the projected receipt is anonymous.
      if (legacy)
        return {
          action: 'unavailable',
          value: legacy,
          pins: [connectionPin(connection)],
        };
    }
    if (uuid.test(value?.connectionId ?? '')) {
      const answer = decision(value.answer);
      if (answer)
        return {
          action: 'answer',
          value: { connectionId: value.connectionId, answer },
          pins: [connectionPin({ id: value.connectionId })],
        };
    }
  }
  if (action === 'list' && Array.isArray(value?.connections))
    return { action, value, pins: value.connections.map(connectionPin) };
  if (
    (action === 'status' || action === 'connect') &&
    uuid.test(value?.connection?.id ?? '') &&
    Array.isArray(value.connection.tools)
  ) {
    const connection = value.connection;
    return {
      action,
      value,
      pins: [
        connectionPin(connection),
        ...connection.tools.map((tool) => toolPin(connection.id, tool)),
      ],
    };
  }
  return { action, pins: [unknownSource] };
}

function dispatchPins(data) {
  if (!Array.isArray(data?.pins) || data.pins.length > maxPins)
    return [unknownSource];
  return data.pins.map((pin) => {
    if (!uuid.test(pin?.id ?? '')) return unknownSource;
    if (pin.kind === 'operation') return { kind: pin.kind, id: pin.id };
    if (pin.kind === 'connection' && pin.digest === undefined)
      return { kind: pin.kind, id: pin.id };
    if (
      ['connection', 'tool'].includes(pin.kind) &&
      /^[a-f\d]{64}$/.test(pin.digest)
    )
      return { kind: pin.kind, id: pin.id, digest: pin.digest };
    return unknownSource;
  });
}

/** Store only source identities from the admitted native request. The original
 * tool messages, current surface and step lifecycle remain owned by DSH. */
export function recordMcpModelDispatch(session, purpose, pins) {
  if (!session || (purpose && purpose !== 'compaction')) return;
  const kind = purpose === 'compaction' ? 'compaction' : 'step';
  const events = session.snapshotEvents();
  const anchor = events.findLast(
    ({ type }) => type === `${kind}/start` || type === `${kind}/end`,
  );
  if (anchor?.type !== `${kind}/start`) return;
  const prior = events.findLast(
    ({ type }) => type === recordType || type === `${kind}/start`,
  );
  if (
    prior?.data.anchor === anchor.seq &&
    JSON.stringify(prior.data.pins) === JSON.stringify(pins)
  )
    return;
  appendPluginRecord(session, recordType, { kind, anchor: anchor.seq, pins });
}

/** Native replacements link to their original result, and summaries link to
 * the selected surface. Neither inherits whatever happened later in the log. */
function journalProof(events, toolName) {
  const calls = new Map();
  const originals = new Map();
  const messages = new Map();
  const bySequence = new Map();
  const checkpoints = new Map();
  const dispatches = new Map();
  let step;
  let compaction;
  let legacySources = [];
  for (const event of events) {
    const record = pluginRecordOf(event);
    if (record?.type === recordType) {
      const { anchor, kind } = record.data ?? {};
      if (
        anchor !== undefined &&
        ((kind === 'step' && anchor === step) ||
          (kind === 'compaction' && anchor === compaction))
      )
        dispatches.set(anchor, dispatchPins(record.data));
      continue;
    }
    let pins = (event.sourceEventSeqs ?? []).flatMap(
      (seq) => bySequence.get(seq) ?? [],
    );
    let message;
    if (event.type === 'step/start') step = event.seq;
    if (event.type === 'compaction/start') compaction = event.seq;
    if (event.type === 'assistant/message') {
      message = event.data.message;
      pins = limitedPins(pins, dispatches.get(step) ?? legacySources);
      readCalls(message, toolName, calls, pins);
    } else if (event.type === 'system/message') {
      pins = event.data.message.content.flatMap((block) =>
        block.type === 'text'
          ? mcpCatalogPins(readMcpCatalogText(block.text).tools)
          : [],
      );
      legacySources = limitedPins(legacySources, pins);
    } else if (event.type === 'tool/result') {
      message = event.data.message;
      const original = messages.get(message.id);
      if (original) {
        pins = limitedPins(pins, original);
      } else {
        const call = calls.get(message.toolCallId);
        const source = call?.action && {
          ...directResult(message, call),
          originalText:
            message.content.length === 1 && message.content[0]?.type === 'text'
              ? message.content[0].text
              : undefined,
        };
        if (source) {
          originals.set(message.id, source);
          legacySources = limitedPins(legacySources, source.pins);
        }
        pins = limitedPins(pins, call?.pins ?? [], source?.pins ?? []);
      }
    } else if (event.type === 'compaction/summary') {
      pins =
        dispatches.get(compaction) ??
        limitedPins(
          pins,
          event.data.shadowedSeqs.flatMap((seq) => bySequence.get(seq) ?? []),
        );
      checkpoints.set(event.data.compactionId, pins);
    } else if (event.type === 'user/message') {
      message = event.data;
      if (message.source?.kind === 'compact-checkpoint') {
        pins = checkpoints.get(message.source.compactionId) ?? [unknownSource];
      }
    }
    if (pins.length) bySequence.set(event.seq, pins);
    if (message?.id) messages.set(message.id, pins);
  }
  return {
    originals,
    messages,
    checkpoints,
    relevant: originals.size > 0 || bySequence.size > 0,
  };
}

export function readStoredMcpMetadata(
  messages,
  toolName,
  events,
  legacyCatalogHeading,
) {
  const journal = journalProof(events, toolName, legacyCatalogHeading);
  const calls = new Map();
  const results = new Map();
  const connectionIds = new Set();
  const operationIds = new Set();
  for (const message of messages) {
    if (
      message.source?.kind === 'compact-checkpoint' &&
      !journal.messages.has(message.id)
    )
      journal.messages.set(
        message.id,
        journal.checkpoints.get(message.source.compactionId) ?? [unknownSource],
      );
    if (message.role === 'assistant') readCalls(message, toolName, calls);
    const call = calls.get(message.toolCallId);
    const source =
      journal.originals.get(message.id) ??
      (message.role === 'tool' && call?.action
        ? {
            ...directResult(message, call),
            originalText: message.content[0]?.text,
          }
        : undefined);
    if (source) results.set(message, { call, source });
    for (const pin of [
      ...(source?.pins ?? []),
      ...(journal.messages.get(message.id) ?? []),
    ]) {
      if (pin.kind === 'operation') operationIds.add(pin.id);
      if (pin.kind === 'tool' || pin.kind === 'connection')
        connectionIds.add(pin.id);
    }
  }
  if (connectionIds.size > maxIds || operationIds.size > maxIds)
    throw Error('MCP_MODEL_HISTORY_LIMIT');
  return {
    messages: journal.messages,
    results,
    relevant: journal.relevant || results.size > 0,
    connectionIds: [...connectionIds],
    operationIds: [...operationIds],
  };
}

function publicConnection(value) {
  const {
    id,
    name,
    endpoint,
    enabled,
    disconnected,
    discoveryState,
    discoveryCode,
  } = value;
  return {
    id,
    name,
    endpoint,
    enabled,
    disconnected,
    discoveryState,
    discoveryCode,
  };
}

function fitMetadata(message, value, originalText) {
  const text = JSON.stringify(value);
  const [block, extra] = message.content;
  if (!extra && block?.type === 'text' && block.text === originalText)
    return text;
  // Do not reconstruct text that compaction has already removed.
  const budget = message.content.reduce(
    (length, part) =>
      length + (part.type === 'text' ? Buffer.byteLength(part.text) : 0),
    0,
  );
  const shortened = '{"shortened":true}';
  return Buffer.byteLength(shortened) <= budget ? shortened : null;
}

function safeCallArguments(action, value, connections) {
  if (action === 'list') return { action };
  if (action === 'describe')
    return {
      action,
      connectionId: value.tool.connectionId,
      tool: value.tool.name,
    };
  if (action === 'status')
    return { action, connectionId: value.connectionId ?? value.connection.id };
  const connection = connections.get(
    value.connectionId ?? value.connection?.id,
  );
  return connection
    ? {
        action: 'connect',
        name: connection.name,
        endpoint: connection.endpoint,
      }
    : {};
}

export function projectStoredMcpMetadata(messages, stored, authority) {
  const authorized = new Set(authority.results);
  const connections = new Map(
    authority.connections.map((item) => [item.id, item]),
  );
  const toolSources = new Set();
  for (const tool of authority.tools) {
    const pin = toolPin(tool.connectionId, tool);
    if (pin.kind === 'tool') toolSources.add(JSON.stringify(pin));
  }
  function allowed(pin) {
    if (pin.kind === 'operation') return authorized.has(pin.id);
    if (pin.kind === 'tool') return toolSources.has(JSON.stringify(pin));
    if (pin.kind !== 'connection') return false;
    const current = connections.get(pin.id);
    return (
      current !== undefined &&
      (pin.digest === undefined || connectionPin(current).digest === pin.digest)
    );
  }

  const dropped = new Set();
  const droppedCalls = new Set();
  const metadata = new Map();
  const safeCalls = new Map();
  let withheldOperation = false;
  let refusedOperation = false;
  for (const message of messages) {
    const inherited = stored.messages.get(message.id) ?? [];
    const result = stored.results.get(message);
    if (
      message.role === 'assistant' &&
      inherited.some((pin) => !allowed(pin))
    ) {
      dropped.add(message);
      for (const block of message.content)
        if (block.type === 'tool-call') droppedCalls.add(block.id);
    } else if (result) {
      const { call, source } = result;
      const { action, value, pins } = source;
      const refusal =
        value?.status === 'blocked' &&
        value.output === '' &&
        definitiveRefusals.has(value.code);
      if (
        authority.enabled &&
        action === 'operation' &&
        call &&
        pins.every(allowed)
      ) {
        if (dropped.has(call.owner)) {
          dropped.add(message);
          refusedOperation ||= refusal;
          withheldOperation ||= !refusal;
        }
        continue;
      }

      if (authority.enabled && action === 'unavailable' && call) {
        // Keep the stopped result paired without replaying a disconnected
        // connection's identifier, endpoint or historical call arguments.
        safeCalls.set(message.toolCallId, { action: call.action });
        metadata.set(message, { text: JSON.stringify(value), pins: [] });
        continue;
      }

      if (authority.enabled && action === 'error' && call) {
        if (pins.every(allowed) && !dropped.has(call.owner)) continue;
        // Preserve a corrective error without sending an inaccessible target or
        // the arguments of a call derived from revoked history.
        safeCalls.set(message.toolCallId, {});
        metadata.set(message, {
          text: 'MCP_TOOL_UNAVAILABLE: this application request failed. Check current application permissions and arguments before trying again.',
          pins: [],
        });
        continue;
      }

      let safe;
      let used = pins;
      if (authority.enabled && call && value && action === 'list') {
        safe = {
          connections: value.connections
            .filter((item) => allowed(connectionPin(item)))
            .map(publicConnection),
        };
        used = safe.connections.map(connectionPin);
      } else if (
        authority.enabled &&
        call &&
        value &&
        ['status', 'connect'].includes(action) &&
        allowed(pins[0])
      ) {
        const connection = value.connection;
        const tools = connection.tools
          .filter((tool) => allowed(toolPin(connection.id, tool)))
          .map(describeTool);
        safe = {
          connection: { ...publicConnection(connection), tools },
          needsLogin: value.needsLogin,
          requestId: value.requestId,
          managePath: value.managePath,
          loginPath: value.loginPath,
          instruction: value.instruction,
        };
        used = [pins[0], ...tools.map((tool) => toolPin(connection.id, tool))];
      } else if (
        authority.enabled &&
        call &&
        value &&
        action === 'describe' &&
        pins.every(allowed)
      ) {
        safe = {
          tool: {
            connectionId: value.tool.connectionId,
            ...describeTool(value.tool),
            schemaDigest: value.tool.schemaDigest,
          },
          instruction: value.instruction,
        };
      } else if (
        authority.enabled &&
        call &&
        value &&
        action === 'answer' &&
        pins.every(allowed)
      ) {
        safe = {
          ...value,
          instruction: value.answer.pending
            ? '用户还没确认连接。先继续不依赖它的工作，随后再查询状态。'
            : applicationConnectionInstruction(value.answer),
        };
      }
      const text = safe && fitMetadata(message, safe, source.originalText);
      if (text) {
        metadata.set(message, { text, pins: used });
        if (dropped.has(call.owner))
          safeCalls.set(
            message.toolCallId,
            safeCallArguments(call.action, value, connections),
          );
      } else {
        dropped.add(message);
        if (call) droppedCalls.add(message.toolCallId);
        if (action === 'operation') {
          refusedOperation ||= refusal;
          withheldOperation ||= !refusal;
        }
      }
    } else if (inherited.some((pin) => !allowed(pin))) {
      dropped.add(message);
      if (message.role === 'tool') droppedCalls.add(message.toolCallId);
    }
  }

  const emitted = [];
  const history = messages.flatMap((message) => {
    if (dropped.has(message) && message.role !== 'assistant') return [];
    if (
      message.role === 'tool' &&
      droppedCalls.has(message.toolCallId) &&
      !safeCalls.has(message.toolCallId)
    )
      return [];
    const safe = metadata.get(message);
    const pins =
      safe?.pins ??
      stored.messages.get(message.id) ??
      stored.results.get(message)?.source.pins ??
      [];
    if (safe) {
      emitted.push(...pins);
      const content = [{ type: 'text', text: safe.text }];
      return [{ ...message, content }];
    }
    if (message.role !== 'assistant') {
      emitted.push(...pins);
      return [message];
    }
    const content = message.content.flatMap((block) => {
      if (block.type === 'tool-call' && safeCalls.has(block.id))
        return [
          { ...block, arguments: JSON.stringify(safeCalls.get(block.id)) },
        ];
      if (
        dropped.has(message) ||
        (block.type === 'tool-call' && droppedCalls.has(block.id))
      )
        return [];
      return [block];
    });
    if (content.length && !dropped.has(message)) emitted.push(...pins);
    if (
      content.length === message.content.length &&
      content.every((block, index) => block === message.content[index])
    )
      return [message];
    return content.length
      ? [
          {
            ...message,
            content,
            source: {
              kind: 'model',
              provider: message.source.provider,
              model: message.source.model,
            },
          },
        ]
      : [];
  });
  return {
    messages: history,
    pins: limitedPins(emitted.filter(allowed)),
    withheldOperation,
    refusedOperation,
  };
}

export function mcpCatalogPins(tools) {
  return limitedPins(tools.map((tool) => toolPin(tool.connectionId, tool)));
}
