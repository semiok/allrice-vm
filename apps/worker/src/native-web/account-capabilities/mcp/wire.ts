import { createHash } from 'node:crypto';
import type { z as Zod } from 'zod';
import {
  mcpModelHistoryLimit,
  mcpModelHistoryPinSchema,
} from '../model-disclosure-wire.js';

export const accountMcpPath = '/v1/account-mcp';
export const accountMcpResultKey = 'allrice/mcp-result';
export const accountMcpUnknownOutcomeCode = 'MCP_WRITE_OUTCOME_UNKNOWN';
export const accountMcpUnknownOutcomeMessage =
  '刚才网络或应用响应异常，无法确认操作是否已在应用中生效。为防止重复执行，本轮已停止自动重试。请用一句话提示用户去对应应用查看，如需重发，请在下一条消息中告知。';
export const accountMcpToolRecord = 'plugin:allrice/mcp-tool-result';
export const accountMcpDispatchRecord = 'plugin:allrice/mcp-dispatch';
export const accountMcpCallKey = 'allrice/call';
export const accountMcpScopeHeader = 'x-allrice-mcp-scope';
export const accountMcpFileLimit = 8 * 1024 * 1024;
export const accountMcpHistoryLimit = mcpModelHistoryLimit;

export function accountMcpUnknownWriteResult() {
  // The MCP ledger and same-task guard stop writes while the model can reply.
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: accountMcpUnknownOutcomeMessage }],
    error: {
      message: accountMcpUnknownOutcomeMessage,
      info: { name: 'Error', code: accountMcpUnknownOutcomeCode },
    },
  };
}

export const accountMcpApps = [
  'feishu',
  'notion',
  'github',
  'linear',
  'gmail',
] as const;

export function isAccountMcpTool(name: string) {
  return accountMcpApps.some((app) => name.startsWith(`mcp__${app}__`));
}

export function accountMcpWire(z: typeof Zod) {
  const id = z.string().min(1).max(256);
  const generation = z.int().positive();
  const appKey = z.enum(accountMcpApps);
  const scope = z.strictObject({
    id,
    hostGeneration: z.uuid(),
    mount: z.object({ appKey, generation }).optional(),
  });
  const task = z.strictObject({
    taskId: z.uuid(),
    claimId: z.uuid(),
    nativeAttemptId: z.uuid().nullable(),
  });
  const pin = mcpModelHistoryPinSchema(z);
  const call = task.extend({
    nativeSessionId: id,
    assistantId: id,
    assistantSequence: z.int().nonnegative(),
    sequence: z.int().nonnegative(),
    callId: id,
    name: id,
    depth: z.int().min(0).max(1),
    parentNativeSessionId: id.optional(),
    subagentEpoch: z.uuid().optional(),
    turn: z.int().nonnegative(),
    stepSequence: z.int().nonnegative(),
    modelExecutionId: z.uuid(),
    modelAttemptId: id,
    modelCursor: z.int().nonnegative(),
    argumentsDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    sources: z.array(pin).max(accountMcpHistoryLimit),
  });
  const catalog = z.strictObject({
    task: task.nullable(),
    history: z.array(pin).max(accountMcpHistoryLimit).optional(),
    services: z
      .array(
        pin.extend({
          tools: z.array(id).max(64).optional(),
          writes: z.array(id).max(64).optional(),
        }),
      )
      .max(accountMcpApps.length),
  });
  const rpc = z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string().max(256), z.int()]).optional(),
    method: id,
    params: z.record(z.string(), z.unknown()).optional(),
  });
  const result = z.object({
    pin: pin.optional(),
    unknown: z.uuid().optional(),
    acknowledgement: z.uuid().optional(),
    notDispatched: z.literal(true).optional(),
    download: z
      .strictObject({
        filename: z.string().max(120),
        data: z.string().max(4 * Math.ceil(accountMcpFileLimit / 3)),
      })
      .optional(),
  });
  const record = z.strictObject({
    callId: id,
    name: id,
    sequence: z.int().nonnegative(),
    pin,
  });
  return { appKey, scope, task, call, catalog, pin, rpc, result, record };
}

export type McpWire = ReturnType<typeof accountMcpWire>;
export type AccountMcpCall = Zod.infer<McpWire['call']>;
export type AccountMcpTask = Zod.infer<McpWire['task']>;
export type AccountMcpScope = Zod.infer<McpWire['scope']>;
export type AccountMcpRpc = Zod.infer<McpWire['rpc']>;
export type AccountMcpReverseCommand = {
  command: 'mcp-runtime';
  generation: string;
  args: {
    id: string;
    mount: AccountMcpScope['mount'];
    rpc: AccountMcpRpc;
    call: AccountMcpCall | undefined;
  };
};
export type AccountMcpPin = Zod.infer<McpWire['pin']>;
export type AccountMcpResultRecord = Zod.infer<McpWire['record']>;

export function accountMcpPinKey(pin: AccountMcpPin) {
  return JSON.stringify([
    pin.workspaceId,
    pin.employeeInstanceId,
    pin.appKey,
    pin.generation,
    pin.feishuAppId ?? null,
    pin.feishuRevision ?? null,
    pin.feishuTool ?? null,
  ]);
}

export function accountMcpGrantMatches(
  grant: AccountMcpPin & { tools?: readonly string[] | undefined },
  source: AccountMcpPin,
) {
  const { feishuTool, ...binding } = source;
  return (
    accountMcpPinKey(grant) === accountMcpPinKey(binding) &&
    (!feishuTool || grant.tools?.includes(feishuTool))
  );
}

export function mcpArgumentsDigest(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(value === undefined ? {} : value))
    .digest('hex');
}

/** A native journal occurrence is known before either side touches a provider. */
export function accountMcpOperationId(call: AccountMcpCall) {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'allrice/mcp-write-v1',
        call.nativeSessionId,
        call.taskId,
        call.assistantId,
        call.callId,
      ]),
    )
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '8' + hex.slice(13, 16),
    'a' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function encodeMcpHeader(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeMcpHeader(header: string | string[] | undefined) {
  if (typeof header !== 'string' || header.length > 4096)
    throw Error('MCP_CONTROL_DENIED');
  return JSON.parse(
    Buffer.from(header, 'base64url').toString('utf8'),
  ) as unknown;
}
