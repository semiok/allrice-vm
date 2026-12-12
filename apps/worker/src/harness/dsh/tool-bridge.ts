import {
  isBoundedReferenceToolName,
  MemoryAdoptionSchema,
} from '@allrice/contracts';
import type { ReferenceImagePort } from '@allrice/database';
import {
  allRiceToolManifest,
  ReferenceReadImageResultSchema,
  ReferenceImageFailureSchema,
} from '@allrice/contracts';

import { HandlerError, isConfirmedToolFailure } from '../../errors.js';
import { projectFinalDeliveryManagedLinks } from '../../final-delivery/projection.js';
import type { HarnessExecutionInput, HarnessToolCall } from '../adapter.js';
import { record, shortText } from './event-projector.js';

export const dshToolEnvelopePrefix = '<allrice_tool_call>';
const toolEnvelopePattern =
  /<allrice_tool_call>\s*([\s\S]*?)\s*<\/allrice_tool_call>/;

export const dshNativeToolNames: ReadonlySet<string> = new Set(
  allRiceToolManifest
    .filter((tool) => tool.transport !== 'envelope')
    .map((tool) => tool.canonicalName),
);

export const dshBrokerNativeToolNames: ReadonlySet<string> = new Set(
  allRiceToolManifest
    .filter((tool) => tool.transport === 'dsh_broker_native')
    .map((tool) => tool.canonicalName),
);

export const dshNativeWireNames: Readonly<Record<string, string>> =
  Object.freeze(
    Object.fromEntries(
      allRiceToolManifest.flatMap((tool) =>
        'dshWireName' in tool
          ? [[tool.dshWireName, tool.canonicalName] as const]
          : [],
      ),
    ),
  );

/**
 * DSH may prefix browser-local attachment links with `sandbox:`, and DSH
 * `MarkdownText` `sanitizeUrl` requires an explicit `http:`/`https:` scheme to
 * render clickable anchors. Strip `sandbox:` on AllRice managed routes and
 * upgrade canonical relative `/api/v1/files/<uuid>` links to the trusted public
 * origin when `ALLRICE_PUBLIC_URL` is configured.
 */
export function normalizeAllRiceManagedFileLinks(answer: string) {
  return projectFinalDeliveryManagedLinks(answer);
}

export const privateDshNativeToolNames: ReadonlySet<string> = new Set([
  'platform.technical.diagnostics',
  'platform.repository.repair',
  'platform.repository.review',
]);

export function isDshNativeTool(name: string) {
  return dshNativeToolNames.has(name) || privateDshNativeToolNames.has(name);
}

export function isDshSearchTool(name: string) {
  return name === 'web.search' || name === 'wechat.article.search';
}

export function dshHostCapabilityInstructions(
  tools: readonly { name: string }[],
) {
  return [
    'Direct shell, filesystem and network access on the DSH Worker host is disabled. Use only capabilities explicitly supplied by AllRice for this turn, including managed AllRice 助手 and cloud tools, within their frozen authorization.',
    ...(tools.some((tool) => tool.name === 'python.execute')
      ? [
          'python.execute is canonical Python computation: omitted language means Python and top-level location defaults to auto, preferring the ready managed AllRice 助手. It is independent of the Node local.process.execute tool. Preserve explicit local requests and local-only data; busy/preparing runtimes wait, unknown outcomes require reconciliation without replay. Publish actual checker-approved bytes before claiming chart delivery.',
        ]
      : []),
    ...(tools.some((tool) => tool.name === 'workspace.export.create')
      ? [
          "workspace.export.create's python workflow uses AllRice's managed runtime. It is independent of local.process.execute, the Node adapter; absence of that tool does not determine whether managed Office execution is available. Use the export tool's top-level location parameter for auto/local/cloud. Runtime availability, generation, formula calculation and preview are separate facts reported by the tool; do not infer success or extra authority.",
        ]
      : []),
  ].join('\n');
}

export function dshToolBridgeInstructions(
  input: Pick<HarnessExecutionInput, 'tools'>,
  runtimeNativeTools?: ReadonlySet<string>,
) {
  const availableNative = (name: string) =>
    isDshNativeTool(name) &&
    (runtimeNativeTools === undefined || runtimeNativeTools.has(name));
  const nativeTools = input.tools.filter((tool) => availableNative(tool.name));
  const bridgedTools = input.tools.filter(
    (tool) => !availableNative(tool.name),
  );
  if (bridgedTools.length === 0) {
    if (nativeTools.length > 0) {
      return [
        dshHostCapabilityInstructions(input.tools),
        'Use the native DSH tools supplied for this turn. Do not emit AllRice XML tool envelopes. Never claim a tool result unless the native call succeeds.',
      ].join('\n');
    }
    return 'No external tools are available. Never claim that a tool was called.';
  }
  const definitions = bridgedTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  return [
    dshHostCapabilityInstructions(input.tools),
    ...(nativeTools.length
      ? [
          `DSH native tools available for this turn: ${nativeTools
            .map((tool) => tool.name)
            .join(
              ', ',
            )}. Call these through their native DSH function definitions; do not use an AllRice XML envelope for them.`,
        ]
      : []),
    'The following additional non-native AllRice tools are available through the Tool Broker envelope:',
    JSON.stringify(definitions),
    'To call exactly one tool, return only <allrice_tool_call>{"id":"unique-id","name":"tool.name","arguments":{}}</allrice_tool_call>.',
    'Do not wrap that envelope in Markdown. Wait for an <allrice_tool_result> response before continuing.',
    'Text emitted alongside a tool envelope is an internal draft and is not delivered to the user. After reading the tool result, return a complete, self-contained answer to the original request, incorporating any corrections; do not return only an addendum to the unseen draft.',
  ].join('\n');
}

export function parseDshToolCall(text: string): HarnessToolCall | null {
  const candidate = text.trim();
  const match = toolEnvelopePattern.exec(candidate);
  if (!match?.[1]) return null;
  const prefix = candidate.slice(0, match.index);
  const suffix = candidate.slice(match.index + match[0].length);
  if (
    prefix.includes(dshToolEnvelopePrefix) ||
    suffix.includes(dshToolEnvelopePrefix)
  ) {
    throw new HandlerError(
      'DSH_TOOL_ENVELOPE_INVALID',
      'DSH returned more than one AllRice tool envelope',
      false,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(match[1]);
  } catch {
    throw new HandlerError(
      'DSH_TOOL_ENVELOPE_INVALID',
      'DSH returned an invalid AllRice tool envelope',
      false,
    );
  }
  const input = record(value);
  const args = record(input?.arguments);
  if (
    typeof input?.id !== 'string' ||
    !input.id ||
    typeof input.name !== 'string' ||
    !input.name ||
    !args
  ) {
    throw new HandlerError(
      'DSH_TOOL_ENVELOPE_INVALID',
      'DSH returned an invalid AllRice tool envelope',
      false,
    );
  }
  return { id: input.id, name: input.name, arguments: args };
}

export function dshInboundToolHandler(
  input: Pick<HarnessExecutionInput, 'tools' | 'onToolCall'> & {
    referenceImage?: (call: {
      id: string;
      name: string;
      nativeSessionId?: string;
      deadlineAt?: number;
    }) => ReferenceImagePort;
    fileReadRoot?: {
      nativeSessionId: string;
      runId: string;
      signal: AbortSignal;
    };
  },
) {
  return async (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    if (method !== 'allrice/tool-call') {
      throw new HandlerError(
        'DSH_INBOUND_REQUEST_DENIED',
        `DSH requested an unsupported Worker method: ${method}`,
        false,
      );
    }
    const id = shortText(params.toolCallId, 240);
    const name = shortText(params.name, 160);
    const args = record(params.arguments);
    if (
      !id ||
      !name ||
      !args ||
      (!dshBrokerNativeToolNames.has(name) &&
        !privateDshNativeToolNames.has(name) &&
        name !== 'web.search')
    ) {
      throw new HandlerError(
        'DSH_NATIVE_TOOL_INVALID',
        'DSH requested an invalid AllRice native tool call',
        false,
      );
    }
    if (!input.tools.some((tool) => tool.name === name)) {
      throw new HandlerError(
        'TOOL_NOT_ALLOWED',
        `DSH requested an unavailable tool: ${name}`,
        false,
      );
    }
    if (!input.onToolCall) {
      throw new HandlerError(
        'TOOL_NOT_ALLOWED',
        'No AllRice Tool Broker is available for this execution',
        false,
      );
    }
    if (
      name === 'workspace.file.read' &&
      (!input.fileReadRoot ||
        params.nativeSessionId !== input.fileReadRoot.nativeSessionId)
    )
      throw new HandlerError(
        'TOOL_NOT_ALLOWED',
        'Native file reads require the admitted root.',
        false,
      );
    if (isBoundedReferenceToolName(name) && (!input.referenceImage || !signal))
      throw new HandlerError(
        'TOOL_NOT_ALLOWED',
        'Image reading requires the admitted cancelable call.',
        false,
      );
    const result = await input
      .onToolCall(
        {
          id,
          name,
          arguments: args,
          ...(name === 'workspace.memory.remember'
            ? {
                memoryAdoption: MemoryAdoptionSchema.safeParse(
                  params.memoryAdoption,
                ).data,
              }
            : {}),
          ...(typeof params.nativeSessionId === 'string'
            ? { nativeSessionId: params.nativeSessionId }
            : {}),
        },
        ...(isBoundedReferenceToolName(name) && input.referenceImage
          ? [
              {
                signal: signal!,
                referenceImage: input.referenceImage({
                  id,
                  name,
                  deadlineAt:
                    typeof params.referenceImageDeadlineAt === 'number'
                      ? params.referenceImageDeadlineAt
                      : undefined,
                  nativeSessionId:
                    typeof params.nativeSessionId === 'string'
                      ? params.nativeSessionId
                      : undefined,
                }),
              },
            ]
          : signal
            ? [{ signal }]
            : []),
      )
      .catch((error: unknown) => {
        if (isBoundedReferenceToolName(name) && error instanceof HandlerError) {
          const denied = ReferenceImageFailureSchema.safeParse({
            code: error.code,
            ...(error.reason ? { reason: error.reason } : {}),
            message: error.message,
            retryable: error.retryable,
          });
          if (denied.success)
            return {
              modelContent: '',
              summary: error.message,
              itemCount: 0,
              referenceImageDenied: {
                callId: id,
                nativeSessionId: params.nativeSessionId,
                error: denied.data,
              },
            };
        }
        if (name !== 'workspace.file.read' || !input.fileReadRoot) throw error;
        input.fileReadRoot.signal.throwIfAborted();
        if (
          !(error instanceof HandlerError) ||
          error.retryable ||
          !isConfirmedToolFailure(error, {
            runId: input.fileReadRoot.runId,
            callId: id,
            toolName: name,
          })
        )
          throw error;
        return {
          modelContent: '',
          summary: error.message,
          itemCount: 0,
          fileReadDenied: {
            callId: id,
            nativeSessionId: input.fileReadRoot.nativeSessionId,
            code: error.code,
            message: error.message,
          },
        };
      });
    if (name === 'workspace.file.read')
      input.fileReadRoot!.signal.throwIfAborted();
    if ('fileReadDenied' in result || 'referenceImageDenied' in result)
      return result;
    return {
      modelContent: result.modelContent,
      ...(name === 'workspace.reference.read_image' ||
      (name === 'workspace.reference.archive_read' && args.as === 'image')
        ? {
            referenceImage: ReferenceReadImageResultSchema.parse(
              result.referenceImage,
            ),
          }
        : {}),
      summary: result.summary,
      ...(result.itemCount === undefined
        ? {}
        : { itemCount: result.itemCount }),
    };
  };
}
