import { z } from 'zod';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';

export type FeishuRequest = {
  path: string;
  method?: 'GET' | 'POST' | 'PUT';
  query?: Record<string, string | number | undefined>;
  body?: object;
};

export type ProviderTool = {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  access: 'read' | 'write';
  prepare(value: unknown):
    | { invalidFields: string[] }
    | {
        hosted: { slug: string; version: string; arguments: object };
      }
    | {
        feishu: (operationId: string) => FeishuRequest;
        wiki?: 'document' | 'file';
        filename?: string;
      };
};

function invalidFields(issues: readonly z.core.$ZodIssue[]) {
  return [
    ...new Set(
      issues.flatMap((issue) =>
        typeof issue.path[0] === 'string'
          ? [issue.path[0]]
          : issue.code === 'unrecognized_keys'
            ? ['额外参数']
            : ['参数对象'],
      ),
    ),
  ].slice(0, 12);
}

export function providerTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  inputSchema: Schema,
  access: ProviderTool['access'],
  prepare: (
    input: z.output<Schema>,
  ) => Exclude<
    ReturnType<ProviderTool['prepare']>,
    { invalidFields: string[] }
  >,
): ProviderTool {
  return {
    name,
    description,
    inputSchema,
    access,
    prepare(value) {
      const parsed = inputSchema.safeParse(value);
      return parsed.success
        ? prepare(parsed.data)
        : { invalidFields: invalidFields(parsed.error.issues) };
    },
  };
}

export type HostedApp = Exclude<McpServiceAppKey, 'feishu'>;

export const nonempty = (max: number) => z.string().min(1).max(max);
export const identifier = nonempty(256).regex(/^[A-Za-z0-9_-]+$/);
export const pageToken = nonempty(2048);
