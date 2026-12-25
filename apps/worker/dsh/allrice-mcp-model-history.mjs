import { isDeepStrictEqual } from 'node:util';

const metadataActions = new Set(['connect', 'describe', 'status']);
const connectionUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Only native MCP metadata calls own the associated tool-result payloads. */
export function readStoredMcpMetadata(messages, toolName) {
  const calls = new Map();
  const metadata = new Map();
  const connectionIds = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') {
      calls.clear();
      for (const block of message.content) {
        if (block.type !== 'tool-call' || block.name !== toolName) continue;
        const action = parsed(block.arguments)?.action;
        if (metadataActions.has(action)) calls.set(block.id, action);
      }
    }
    if (message.role !== 'tool') continue;
    const action = calls.get(message.toolCallId);
    if (!action) continue;
    const entries = new Map();
    for (const block of message.content) {
      if (block.type !== 'text') continue;
      const value = parsed(block.text);
      const id =
        action === 'describe'
          ? value?.tool?.connectionId
          : value?.connection?.id;
      if (!connectionUuid.test(id ?? '')) continue;
      if (
        action !== 'describe' &&
        (!Array.isArray(value.connection.tools) ||
          !value.connection.tools.length)
      )
        continue;
      connectionIds.add(id);
      entries.set(block, { action, id, value });
    }
    if (entries.size) metadata.set(message, entries);
  }
  return { metadata, connectionIds: [...connectionIds].slice(-128) };
}

export function projectStoredMcpMetadata(messages, metadata, authorized) {
  const permissions = new Map(
    authorized.map((tool) => [`${tool.connectionId}:${tool.name}`, tool]),
  );
  const matches = (id, old) => {
    const current = permissions.get(`${id}:${old.name}`);
    return current &&
      current.description === old.description &&
      current.risk === old.risk &&
      isDeepStrictEqual(current.inputSchema, old.inputSchema)
      ? current
      : undefined;
  };
  let derived = false;
  let disclosure = false;
  const projected = messages.flatMap((message) => {
    if (
      message.role === 'user' &&
      message.source?.kind !== 'compact-checkpoint'
    )
      derived = false;
    if (derived && message.role === 'assistant') {
      const content = message.content.filter(
        (block) => block.type === 'tool-call',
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
    }
    if (derived && message.source?.kind === 'compact-checkpoint') return [];
    const entries = metadata.get(message);
    if (!entries) return [message];
    const content = message.content.map((block) => {
      const entry = entries.get(block);
      if (!entry) return block;
      const { action, id, value } = entry;
      const originals =
        action === 'describe' ? [value.tool] : value.connection.tools;
      const tools = originals.flatMap((tool) => matches(id, tool) ?? []);
      if (tools.length) disclosure = true;
      if (tools.length < originals.length) derived = true;
      if (!tools.length)
        return {
          ...block,
          text: JSON.stringify({
            code: 'MCP_UNAVAILABLE',
            instruction:
              'Earlier application metadata is no longer authorized. Use the current catalog.',
          }),
        };
      if (action === 'describe') return block;
      const { credentialReference: _credentialReference, ...connection } =
        value.connection;
      return {
        ...block,
        text: JSON.stringify({
          ...value,
          connection: { ...connection, tools },
        }),
      };
    });
    return content.some((block, index) => block !== message.content[index])
      ? [{ ...message, content }]
      : [message];
  });
  return { messages: projected, disclosure };
}
