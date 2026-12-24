import type { z as Zod } from 'zod';

export const accountMcpPath = '/v1/account-mcp';
export const accountMcpResultKey = 'allrice/mcp-result';
export const accountMcpToolRecord = 'plugin:allrice/mcp-tool-result';
export const accountMcpDispatchRecord = 'plugin:allrice/mcp-dispatch';
export const accountMcpCallHeader = 'x-allrice-mcp-call';
export const accountMcpScopeHeader = 'x-allrice-mcp-scope';
export const accountMcpFileLimit = 8 * 1024 * 1024;
export const accountMcpHistoryLimit = 128;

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
  const task = z.strictObject({ taskId: z.uuid(), claimId: z.uuid() });
  const call = task.extend({
    nativeSessionId: id,
    assistantId: id,
    assistantSequence: z.int().nonnegative(),
    sequence: z.int().nonnegative(),
    callId: id,
    name: id,
    depth: z.int().nonnegative(),
  });
  const pin = z.strictObject({
    employeeInstanceId: z.uuid(),
    appKey,
    generation,
    feishuAppId: id.optional(),
    feishuRevision: z.int().nonnegative().optional(),
  });
  const catalog = z.strictObject({
    task: task.nullable(),
    services: z
      .array(pin.extend({ tools: z.array(id).max(64).optional() }))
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
    pin.employeeInstanceId,
    pin.appKey,
    pin.generation,
    pin.feishuAppId ?? null,
    pin.feishuRevision ?? null,
  ]);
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
