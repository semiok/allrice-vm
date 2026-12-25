import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
import {
  projectStoredMcpMetadata,
  readStoredMcpMetadata,
} from './allrice-mcp-model-history.mjs';
import { withMcpModelSendFence } from './allrice-mcp-model-send.mjs';

const legacyCatalogHeading = 'Frozen, explicitly granted MCP tool catalog (';
const mcpWireTool = 'cloud_mcp_call';

function withoutStoredCatalog(text) {
  if (!text.includes(legacyCatalogHeading)) return text;
  const sections = text.split('\n\n');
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
    if (!payload) throw Error('MCP_MODEL_HISTORY_UNAVAILABLE');
    const remainder = sections[end].slice(payload.length);
    sections.splice(start, end - start + 1, ...(remainder ? [remainder] : []));
    if (!remainder) start--;
  }
  return sections.join('\n\n');
}

function redactSystemMessage(message) {
  if (message.role !== 'system' || message.source?.kind !== 'system-prompt')
    return message;
  const content = message.content.map((block) => {
    if (block.type !== 'text') return block;
    const text = withoutStoredCatalog(block.text);
    return text === block.text ? block : { ...block, text };
  });
  return content.some((block, index) => block !== message.content[index])
    ? { ...message, content }
    : message;
}

/** The public adapter receives a request view after DSH middleware and resolved
 * adapter selection. Keep the native prepared route, log and retry ownership. */
export default class McpModelRuntime extends LlmRuntime {
  setMcpModelAuthorization(authorize, mcpToolInstalled, mcpJournal) {
    this.mcpModelAuthorization = authorize;
    this.mcpToolInstalled = mcpToolInstalled;
    this.mcpJournal = mcpJournal;
  }

  registerAdapter(providers, adapter) {
    const runtime = this;
    return super.registerAdapter(
      providers,
      new Proxy(adapter, {
        get(target, key) {
          if (key === 'prepareCall') {
            return async (...args) => {
              const prepared = await target.prepareCall(...args);
              return {
                ...prepared,
                stream: (request) =>
                  runtime.mcpModelAuthorization
                    ? runtime.projectMcpRequest(request, prepared)
                    : prepared.stream(request),
              };
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    );
  }

  async *projectMcpRequest(request, prepared) {
    const toolInstalled = this.mcpToolInstalled();
    const history = request.messages.flatMap((message) => {
      if (
        toolInstalled ||
        message.role !== 'developer' ||
        message.source?.kind !== 'tool-registry'
      )
        return [redactSystemMessage(message)];
      const content = message.content.filter(
        (block) => block.toolName !== mcpWireTool,
      );
      if (content.length === message.content.length) return [message];
      return content.length ? [{ ...message, content }] : [];
    });
    const tools = toolInstalled
      ? request.tools
      : request.tools?.filter(({ name }) => name !== mcpWireTool);
    const exposesCatalog =
      toolInstalled &&
      !request.purpose &&
      tools?.some(({ name }) => name === mcpWireTool);
    const stored = readStoredMcpMetadata(
      history,
      mcpWireTool,
      this.mcpJournal(request.sessionId),
      legacyCatalogHeading,
    );
    const { connectionIds, operationIds } = stored;
    const readAuthority = () =>
      this.mcpModelAuthorization(request, connectionIds, operationIds);
    const authority =
      toolInstalled &&
      (exposesCatalog || connectionIds.length || operationIds.length)
        ? await readAuthority()
        : { catalog: '', tools: [], results: [] };
    const catalog = exposesCatalog ? authority.catalog : '';
    const { messages, disclosure, withheldOperation } =
      projectStoredMcpMetadata(history, stored, authority);
    request.signal?.throwIfAborted();
    const priorSystem =
      request.system === undefined
        ? undefined
        : withoutStoredCatalog(request.system);
    const receiptNotice = withheldOperation
      ? 'Earlier application output was withheld. Preserve recorded outcomes and never repeat an operation whose effects are unknown.'
      : '';
    const system =
      catalog || receiptNotice
        ? [catalog, receiptNotice, priorSystem].filter(Boolean).join('\n\n')
        : priorSystem;
    const redacted =
      messages.length !== request.messages.length ||
      messages.some((message, index) => message !== request.messages[index]);
    const open = () =>
      prepared.stream(
        system !== request.system ||
          redacted ||
          tools?.length !== request.tools?.length
          ? {
              ...request,
              ...(system !== undefined ? { system } : {}),
              messages,
              ...(tools ? { tools } : {}),
            }
          : request,
      );
    if (catalog || disclosure) {
      yield* withMcpModelSendFence(open, async () => {
        if (!isDeepStrictEqual(authority, await readAuthority()))
          throw Error('MCP_MODEL_AUTHORITY_CHANGED');
      });
    } else yield* open();
  }
}
