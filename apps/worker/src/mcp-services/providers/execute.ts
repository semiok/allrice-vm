import { z } from 'zod';
import { openReferenceArchive } from '@allrice/file-archives';
import { accountMcpFileLimit } from '../../native-web/account-capabilities/mcp/wire.js';
import { createPinnedMcpFetch } from '../../mcp/egress.js';
import { serializeMcpModelResult } from '../../mcp/result.js';
import {
  type McpServiceScope,
  McpServiceError,
} from '@allrice/database/mcp-services';
import {
  composioUserId,
  hostedAccountId,
  type HostedOAuthConfig,
} from '../oauth/composio.js';
import type { FeishuRequest, ProviderTool } from './tools.js';

const feishuOrigin = 'https://open.feishu.cn/open-apis';
const composioOrigin = 'https://backend.composio.dev/api/v3';
const mcpAttachmentMaxBytes = accountMcpFileLimit;
const mcpJsonMaxBytes = 1_048_576;

export type McpDownload = { filename: string; data: string };
export type McpProviderResult =
  | { kind: 'data'; value: unknown; reference: string | null }
  | { kind: 'download'; file: McpDownload };

export class McpProviderNotAccepted extends Error {
  constructor() {
    super('MCP_PROVIDER_NOT_ACCEPTED');
  }
}

export async function boundedBytes(response: Response, limit: number) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const buffers: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(buffers, bytes);
      bytes += chunk.value.length;
      if (bytes > limit) throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
      buffers.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function json(response: Response) {
  // Auth and entitlement denials at the provider front door are definitive.
  // Treat other failures conservatively. A proxy 5xx can follow a write.
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403].includes(response.status))
      throw new McpProviderNotAccepted();
    throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  }
  return JSON.parse(
    (await boundedBytes(response, mcpJsonMaxBytes)).toString('utf8'),
  ) as unknown;
}

const feishuReply = z.object({
  code: z.number(),
  data: z.unknown().optional(),
});
const wikiNode = z.object({
  node: z.object({
    obj_token: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
    obj_type: z.string(),
  }),
});
const hostedReply = z.object({
  successful: z.literal(true),
  data: z.unknown(),
  log_id: z.string().max(256).optional(),
});
const safeReference = /^[A-Za-z0-9_-]{1,256}$/;

function providerReference(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  for (const field of [
    'id',
    'message_id',
    'event_id',
    'document_id',
    'record_id',
  ]) {
    const value = row[field];
    if (typeof value === 'string' && safeReference.test(value)) return value;
  }
  for (const field of ['document', 'record', 'event', 'issue']) {
    const value = row[field];
    if (value && typeof value === 'object') {
      const nested = providerReference(value);
      if (nested) return nested;
    }
  }
  return null;
}

export const managedFeishuDownload: typeof fetch = (input, init) => {
  if (typeof input !== 'string' || !init?.signal || init.method !== 'GET')
    throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  return createPinnedMcpFetch({
    endpoint: input,
    bearerToken:
      new Headers(init.headers).get('authorization')?.slice(7) ?? null,
    assertAuthorized: async () => init.signal?.throwIfAborted(),
    signal: init.signal,
    responseMaxBytes: mcpAttachmentMaxBytes,
  })(input, init);
};

type FeishuTool = Extract<
  ReturnType<ProviderTool['prepare']>,
  { feishu: unknown }
>;

const officeParts = {
  docx: 'word/document.xml',
  xlsx: 'xl/workbook.xml',
  pptx: 'ppt/presentation.xml',
};

async function matchesFile(
  filename: string,
  bytes: Buffer,
  signal: AbortSignal,
) {
  const extension = filename.toLowerCase().split('.').at(-1);
  if (extension === 'pdf')
    return (
      /^%PDF-[12]\.[0-9]/u.test(bytes.subarray(0, 8).toString('ascii')) &&
      /%%EOF\s*$/u.test(bytes.subarray(-1024).toString('ascii'))
    );
  if (extension === 'docx' || extension === 'xlsx' || extension === 'pptx') {
    try {
      const archive = await openReferenceArchive(bytes, { signal });
      try {
        const paths = new Set(
          archive.entries
            .filter(({ kind }) => kind === 'file')
            .map(({ path }) => path),
        );
        return (
          paths.has('[Content_Types].xml') &&
          paths.has('_rels/.rels') &&
          paths.has(officeParts[extension])
        );
      } finally {
        archive.close();
      }
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }
  if (
    !bytes
      .subarray(0, 8)
      .equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
  )
    return false;
  const stream =
    extension === 'doc'
      ? 'WordDocument'
      : extension === 'xls'
        ? 'Workbook'
        : 'PowerPoint Document';
  return bytes.includes(Buffer.from(stream + '\0', 'utf16le'));
}

export async function executeFeishuTool(input: {
  fetchProvider: typeof fetch;
  fetchDownload: typeof fetch;
  beforeFollowup(): Promise<void>;
  tool: FeishuTool;
  operationId: string;
  token: string;
  sensitive?: readonly string[];
  signal: AbortSignal;
}): Promise<McpProviderResult> {
  const { fetchProvider, fetchDownload, tool, token, signal } = input;
  const authorization = 'Bearer ' + token;
  const request = (spec: FeishuRequest, download = false) => {
    const url = new URL(feishuOrigin + spec.path);
    for (const [key, value] of Object.entries(spec.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, String(value));
    signal.throwIfAborted();
    return (download ? fetchDownload : fetchProvider)(url.href, {
      signal,
      redirect: 'error',
      cache: 'no-store',
      method: spec.method ?? 'GET',
      headers: {
        authorization,
        ...(spec.body && { 'content-type': 'application/json; charset=utf-8' }),
      },
      ...(spec.body && { body: JSON.stringify(spec.body) }),
    });
  };
  const read = async (spec: FeishuRequest) => {
    const reply = feishuReply.parse(await json(await request(spec)));
    if (reply.code === 99991679) throw new McpProviderNotAccepted();
    if (reply.code !== 0) throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
    return reply.data;
  };

  let spec = tool.feishu(input.operationId);
  if (tool.wiki) {
    const { node } = wikiNode.parse(await read(spec));
    if (tool.wiki === 'document' && node.obj_type === 'docx')
      spec = { path: `/docx/v1/documents/${node.obj_token}/raw_content` };
    else if (tool.wiki === 'file' && node.obj_type === 'file')
      spec = { path: `/drive/v1/files/${node.obj_token}/download` };
    else throw new McpProviderNotAccepted();
    await input.beforeFollowup();
  }
  if (tool.filename) {
    const file = await request(spec, true);
    if (!file.ok) {
      await file.body?.cancel().catch(() => {});
      throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
    }
    const bytes = await boundedBytes(file, mcpAttachmentMaxBytes);
    if (
      [token, ...(input.sensitive ?? [])].some(
        (secret) => secret && bytes.includes(secret),
      ) ||
      !(await matchesFile(tool.filename, bytes, signal))
    )
      throw new McpProviderNotAccepted();
    return {
      kind: 'download',
      file: { filename: tool.filename, data: bytes.toString('base64') },
    };
  }
  const value = await read(spec);
  return { kind: 'data', value, reference: providerReference(value) };
}

export async function executeHostedTool(input: {
  fetchProvider: typeof fetch;
  tool: Extract<
    ReturnType<ProviderTool['prepare']>,
    { hosted: unknown }
  >['hosted'];
  config: HostedOAuthConfig;
  accountId: string;
  scope: McpServiceScope;
  signal: AbortSignal;
}): Promise<McpProviderResult> {
  const { tool, config, fetchProvider, scope, signal } = input;
  const accountId = hostedAccountId.parse(input.accountId);
  signal.throwIfAborted();
  const response = await fetchProvider(
    `${composioOrigin}/tools/execute/${tool.slug}`,
    {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: {
        'x-api-key': config.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        version: tool.version,
        user_id: composioUserId(scope, config.entitySecret),
        connected_account_id: accountId,
        arguments: tool.arguments,
      }),
    },
  );
  const result = hostedReply.parse(await json(response));
  return {
    kind: 'data',
    value: result.data,
    reference:
      result.log_id && safeReference.test(result.log_id)
        ? result.log_id
        : providerReference(result.data),
  };
}

const privateFields =
  /^(?:access.?token|refresh.?token|app.?secret|api.?key|authorization|cookie|password|client.?secret|credentials?|request.?headers|response.?headers|raw)$/i;
const secretText =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|https?:\/\/[^\s/@:]+:[^\s/@]+@)[^\s"']*/gi;

export function providerModelText(value: unknown, secrets: readonly string[]) {
  const redactText = (text: string) =>
    secrets
      .reduce(
        (value, secret) =>
          secret
            ? value
                .replaceAll(secret, '[已隐藏]')
                .replaceAll(encodeURIComponent(secret), '[已隐藏]')
            : value,
        text,
      )
      .replace(secretText, '[已隐藏]');
  function project(value: unknown, depth = 0): unknown {
    if (depth > 16) return '[内容已省略]';
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value))
      return value.map((item) => project(item, depth + 1));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) =>
          privateFields.test(key)
            ? []
            : [[redactText(key), project(item, depth + 1)]],
        ),
      );
    return value;
  }
  return serializeMcpModelResult({ data: project(value) });
}
