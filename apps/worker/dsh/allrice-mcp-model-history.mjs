import { isDeepStrictEqual } from 'node:util';

const metadataActions = new Set(['connect', 'describe', 'status']);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const humanSources = new Set(['user', 'goal', 'schedule']);
const unconfirmed = Object.freeze({ action: 'unconfirmed' });

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readCalls(message, toolName, calls) {
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue;
    const args = parsed(block.arguments);
    const action = args?.action ?? (args?.tool ? 'operation' : undefined);
    calls.set(block.id, {
      owner: message,
      action:
        block.name === toolName &&
        (metadataActions.has(action) || action === 'operation')
          ? action
          : undefined,
    });
  }
}

function resultProof(message, action) {
  const entries = [];
  for (const block of message.content) {
    if (block.type !== 'text') continue;
    const value = parsed(block.text);
    if (action === 'operation') {
      if (value?.source === 'remote_mcp' && uuid.test(value.operationId ?? ''))
        entries.push({ action, id: value.operationId, value });
      continue;
    }
    const id =
      action === 'describe' ? value?.tool?.connectionId : value?.connection?.id;
    if (!uuid.test(id ?? '')) continue;
    if (action === 'describe')
      entries.push({ action, id, value, tools: [value.tool] });
    else if (Array.isArray(value.connection.tools))
      entries.push({ action, id, value, tools: value.connection.tools });
  }
  return entries.length ? entries : [unconfirmed];
}

/** Read original results by their stable message IDs. Compaction and pruning
 * append events with source links; the provider sees only derived messages. */
function journalProof(events, toolName, legacyCatalogHeading) {
  const calls = new Map();
  const original = new Map();
  const provenance = new Map();
  const checkpoints = new Map();
  let afterResult = [];
  let legacyCatalog = false;
  for (const event of events) {
    const inherited = (event.sourceEventSeqs ?? []).flatMap(
      (seq) => provenance.get(seq) ?? [],
    );
    let proof = inherited;
    if (event.type === 'system/message') {
      legacyCatalog ||= event.data.message.content.some(
        (block) =>
          block.type === 'text' && block.text.includes(legacyCatalogHeading),
      );
    } else if (event.type === 'assistant/message') {
      readCalls(event.data.message, toolName, calls);
      proof = [...inherited, ...afterResult];
    } else if (event.type === 'tool/result') {
      const message = event.data.message;
      const action = calls.get(message.toolCallId)?.action;
      if (action && !original.has(message.id))
        original.set(message.id, resultProof(message, action));
      const source = original.get(message.id) ?? [];
      proof = [...inherited, ...afterResult, ...source];
      if (source.length)
        afterResult = [...new Set([...afterResult, ...source])];
    } else if (event.type === 'compaction/summary') {
      proof = event.data.shadowedSeqs.flatMap(
        (seq) => provenance.get(seq) ?? [],
      );
      if (legacyCatalog) proof.push(unconfirmed);
      checkpoints.set(event.data.compactionId, [...new Set(proof)]);
    } else if (event.type === 'user/message') {
      const source = event.data.source;
      if (humanSources.has(source?.kind)) afterResult = [];
      if (source?.kind === 'compact-checkpoint')
        proof = [...inherited, ...(checkpoints.get(source.compactionId) ?? [])];
    }
    if (proof.length) provenance.set(event.seq, [...new Set(proof)]);
  }
  return { original, checkpoints };
}

export function readStoredMcpMetadata(
  messages,
  toolName,
  events,
  legacyCatalogHeading,
) {
  const calls = new Map();
  const results = new Map();
  const checkpoints = new Map();
  const connectionIds = new Set();
  const operationIds = new Set();
  const journal = journalProof(events, toolName, legacyCatalogHeading);
  for (const message of messages) {
    if (message.role === 'assistant') readCalls(message, toolName, calls);
    let proof;
    if (message.source?.kind === 'compact-checkpoint') {
      proof = journal.checkpoints.get(message.source.compactionId);
      if (proof?.length) checkpoints.set(message, proof);
    }
    if (message.role === 'tool') {
      const call = calls.get(message.toolCallId);
      if (call?.action) {
        proof =
          journal.original.get(message.id) ?? resultProof(message, call.action);
        results.set(message, { call, proof });
      } else if (journal.original.has(message.id)) {
        // Older derived checkpoints may have lost the matching call.
        proof = [unconfirmed];
        results.set(message, { call: undefined, proof });
      }
    }
    for (const entry of proof ?? []) {
      if (!entry.id) continue;
      if (entry.action === 'operation') operationIds.add(entry.id);
      else connectionIds.add(entry.id);
    }
  }
  return {
    results,
    checkpoints,
    connectionIds: [...connectionIds].slice(-128),
    operationIds: [...operationIds].slice(-128),
  };
}

export function projectStoredMcpMetadata(messages, stored, authority) {
  const permissions = new Map(
    authority.tools.map((tool) => [`${tool.connectionId}:${tool.name}`, tool]),
  );
  const operations = new Set(authority.results);
  const eligibleTools = (entry) =>
    entry.tools.filter((old) => {
      const current = permissions.get(`${entry.id}:${old.name}`);
      return (
        current &&
        current.description === old.description &&
        current.risk === old.risk &&
        isDeepStrictEqual(current.inputSchema, old.inputSchema)
      );
    });
  const allowed = (entry) =>
    entry.action === 'operation'
      ? operations.has(entry.id)
      : entry.action !== 'unconfirmed' &&
        eligibleTools(entry).length === entry.tools.length;
  const removedCalls = new Map();
  function removePair(result, message) {
    if (!result.call) return;
    const owner = result.call.owner;
    if (!removedCalls.has(owner)) removedCalls.set(owner, new Set());
    removedCalls.get(owner).add(message.toolCallId);
  }

  let derived = false;
  let disclosure = false;
  let withheldOperation = false;
  const blockedDerivedCalls = new Set();
  const history = messages.flatMap((message) => {
    if (message.role === 'user' && humanSources.has(message.source?.kind)) {
      derived = false;
      blockedDerivedCalls.clear();
    }
    if (message.role === 'assistant' && derived) {
      for (const block of message.content) {
        if (block.type === 'tool-call') blockedDerivedCalls.add(block.id);
      }
      return [];
    }
    if (message.source?.kind === 'compact-checkpoint') {
      const proof = stored.checkpoints.get(message);
      if (derived || proof?.some((entry) => !allowed(entry))) {
        derived = true;
        return [];
      }
      if (proof?.length) disclosure = true;
    }
    if (message.role === 'tool' && blockedDerivedCalls.has(message.toolCallId))
      return [];
    const result = stored.results.get(message);
    if (!result) return [message];
    if (result.proof.every(allowed)) {
      disclosure ||= result.proof.some(
        (entry) => entry.action === 'operation' || entry.tools?.length,
      );
      return [message];
    }

    derived = true;
    const [entry] = result.proof;
    if (
      result.proof.length === 1 &&
      ['status', 'connect'].includes(entry.action)
    ) {
      const tools = eligibleTools(entry);
      if (tools.length) {
        disclosure = true;
        const { credentialReference: _credentialReference, ...connection } =
          entry.value.connection;
        return [
          {
            ...message,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ...entry.value,
                  connection: { ...connection, tools },
                }),
              },
            ],
          },
        ];
      }
    }
    if (result.call?.action === 'operation') withheldOperation = true;
    removePair(result, message);
    return [];
  });
  const projected = history.flatMap((message) => {
    const removed = removedCalls.get(message);
    if (!removed) return [message];
    const content = message.content.filter(
      (block) => block.type === 'tool-call' && !removed.has(block.id),
    );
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
  return { messages: projected, disclosure, withheldOperation };
}
