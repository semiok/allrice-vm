import { McpServiceError } from '@allrice/database/mcp-services';
import type { z } from 'zod';

export async function providerResponse(
  fetchProvider: typeof fetch,
  url: string,
  signal: AbortSignal,
  init: RequestInit,
) {
  try {
    return await fetchProvider(url, {
      ...init,
      signal,
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  }
}

export async function providerJson<T>(
  response: Response,
  schema: z.ZodType<T>,
): Promise<T> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  }
  const json = await response.json().catch(() => null);
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
  return parsed.data;
}

export function jsonBody(body: object) {
  return { 'content-type': 'application/json', body: JSON.stringify(body) };
}
