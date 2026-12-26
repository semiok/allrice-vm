import { NextRequest } from 'next/server';
import { z } from 'zod';
import { accountDisabledCode, type RequestContext } from '@allrice/contracts';
import { IdentityError } from '@allrice/database';
import {
  McpServiceErrorResponseSchema,
  type McpServiceAppKey,
} from '@allrice/contracts/mcp-services';
import {
  McpServiceError,
  mcpServiceScope,
} from '@allrice/database/mcp-services';
import { sessionCookieName } from '../identity/session';
import { accountDisabledLoginId } from '../api-problem';

type Operation =
  | { operation: 'feishu-binding' }
  | { operation: 'connect'; appKey: McpServiceAppKey; origin: string }
  | {
      operation: 'callback';
      appKey: McpServiceAppKey;
      origin: string;
      state: string;
      cancelled: boolean;
      code?: string;
      accountId?: string;
      portalExpiresAt?: number;
    }
  | {
      operation: 'disconnect';
      appKey: McpServiceAppKey;
      connectionGeneration: number;
    };

export const feishuBindingResponse = z.strictObject({
  binding: z
    .strictObject({ appId: z.string().min(1), revision: z.int().nonnegative() })
    .nullable(),
});

export function mcpBrowserSessionToken(request: Request) {
  const token = new NextRequest(request.url, {
    headers: request.headers,
  }).cookies.get(sessionCookieName())?.value;
  if (!token) throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
  return token;
}

export async function requestMcpServicesWorker<T>(
  request: Request,
  context: RequestContext,
  operation: Operation,
  responseSchema: z.ZodType<T>,
): Promise<T> {
  const token = mcpBrowserSessionToken(request);
  const { organizationId, workspaceId, loginSessionId } =
    mcpServiceScope(context);
  let response: Response;
  let json: unknown;
  try {
    const base = new URL(
      process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
        `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
    );
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new Error('Invalid Worker address');
    response = await fetch(new URL('/internal/mcp-services', base), {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(27_000)]),
      body: JSON.stringify({
        ...operation,
        organizationId,
        workspaceId,
        sessionId: loginSessionId,
      }),
    });
    json = await response.json();
  } catch {
    throw new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE');
  }
  if (!response.ok) {
    if (accountDisabledLoginId(response) === loginSessionId)
      throw new IdentityError('account_disabled', loginSessionId);
    const problem = McpServiceErrorResponseSchema.safeParse(json);
    throw new McpServiceError(
      problem.success && problem.data.code !== accountDisabledCode
        ? problem.data.code
        : 'MCP_TEMPORARILY_UNAVAILABLE',
    );
  }
  const result = responseSchema.safeParse(json);
  if (!result.success) throw new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE');
  return result.data;
}
