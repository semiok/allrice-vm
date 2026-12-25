import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
import {
  mcpCatalogPins,
  projectStoredMcpMetadata,
  readMcpCatalogText,
  readStoredMcpMetadata,
  recordMcpModelDispatch,
} from './allrice-mcp-model-history.mjs';
import { withMcpModelSendFence } from './allrice-mcp-model-send.mjs';

const mcpWireTool = 'cloud_mcp_call';

function redactSystemMessage(message) {
  if (message.role !== 'system' || message.source?.kind !== 'system-prompt')
    return message;
  const content = message.content.map((block) => {
    if (block.type !== 'text') return block;
    const { text } = readMcpCatalogText(block.text);
    return text === block.text ? block : { ...block, text };
  });
  return content.some((block, index) => block !== message.content[index])
    ? { ...message, content }
    : message;
}

/** Keep DSH's resolved route, model retry, journal, and provider ownership. */
export default class McpModelRuntime extends LlmRuntime {
  setMcpModelAuthorization(authorize, mcpToolInstalled, mcpSession) {
    this.mcpModelAuthorization = authorize;
    this.mcpToolInstalled = mcpToolInstalled;
    this.mcpSession = mcpSession;
  }

  registerAdapter(providers, adapter) {
    return super.registerAdapter(
      providers,
      new Proxy(adapter, {
        get: (target, key) => {
          if (key === 'prepareCall') {
            return async (...args) => {
              const prepared = await target.prepareCall(...args);
              return {
                ...prepared,
                stream: (request) =>
                  this.mcpModelAuthorization
                    ? this.projectMcpRequest(request, prepared)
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
    const executable = toolInstalled && !request.purpose;
    const history = request.messages.flatMap((message) => {
      if (
        executable ||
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
    const tools = executable
      ? request.tools
      : request.tools?.filter(({ name }) => name !== mcpWireTool);
    const exposesCatalog =
      executable && tools?.some(({ name }) => name === mcpWireTool);
    const previousDeclaration =
      !executable &&
      [
        ...(request.toolHistory?.tools ?? []),
        ...(request.toolHistory?.updates.flatMap(
          ({ additions }) => additions,
        ) ?? []),
      ].some(({ name }) => name === mcpWireTool);
    const session = this.mcpSession(request.sessionId);
    const stored = readStoredMcpMetadata(
      history,
      mcpWireTool,
      session?.snapshotEvents() ?? [],
    );
    const { connectionIds, operationIds } = stored;
    const readAuthority = () =>
      this.mcpModelAuthorization(request, connectionIds, operationIds);
    const authority =
      toolInstalled &&
      (exposesCatalog || connectionIds.length || operationIds.length)
        ? await readAuthority()
        : { catalog: '', tools: [], connections: [], results: [] };
    const catalog = exposesCatalog ? authority.catalog : '';
    const { messages, pins, withheldOperation, refusedOperation } =
      projectStoredMcpMetadata(history, stored, {
        ...authority,
        enabled: toolInstalled,
      });
    request.signal?.throwIfAborted();
    const priorSystem = readMcpCatalogText(request.system).text;
    const addSystemContext = catalog || withheldOperation || refusedOperation;
    const redacted =
      messages.length !== request.messages.length ||
      messages.some((message, index) => message !== request.messages[index]);
    const outgoing =
      addSystemContext ||
      priorSystem !== request.system ||
      redacted ||
      tools?.length !== request.tools?.length ||
      previousDeclaration
        ? {
            ...request,
            ...(priorSystem !== undefined ? { system: priorSystem } : {}),
            messages,
            ...(tools ? { tools } : {}),
          }
        : request;
    if (addSystemContext) {
      outgoing.system = [
        catalog,
        withheldOperation
          ? 'Earlier application output was withheld. Preserve recorded outcomes and never repeat an operation whose effects are unknown.'
          : '',
        refusedOperation
          ? 'An earlier application action was refused and was not executed. Do not treat the refusal as an approval.'
          : '',
        priorSystem,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
    if (previousDeclaration) delete outgoing.toolHistory;
    const sources = [
      ...new Map(
        [...pins, ...mcpCatalogPins(readMcpCatalogText(catalog).tools)].map(
          (pin) => [JSON.stringify(pin), pin],
        ),
      ).values(),
    ];
    const record = () =>
      recordMcpModelDispatch(session, request.purpose, sources);
    const open = () => prepared.stream(outgoing);
    if (catalog || pins.length) {
      yield* withMcpModelSendFence(open, async () => {
        const fresh = await readAuthority();
        const { validUntil, ...freshDisclosure } = fresh;
        const initialDisclosure = { ...authority };
        delete initialDisclosure.validUntil;
        if (!isDeepStrictEqual(initialDisclosure, freshDisclosure))
          throw Error('MCP_MODEL_AUTHORITY_CHANGED');
        record();
        return validUntil;
      });
    } else {
      if (stored.relevant) record();
      yield* open();
    }
  }
}
