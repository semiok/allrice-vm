import type { RequestContext } from '@allrice/contracts';
import type {
  McpServiceAppKey,
  McpServiceErrorCode,
} from '@allrice/contracts/mcp-services';
import type postgres from 'postgres';
import { readContentPrincipal } from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';

export class McpServiceError extends Error {
  constructor(public readonly code: McpServiceErrorCode) {
    super(code);
  }
}

export function mcpServiceProblem(error: unknown): {
  code: McpServiceErrorCode;
  status: number;
} {
  const chain: Error[] = [];
  for (
    let cause = error;
    cause instanceof Error && !chain.includes(cause);
    cause = cause.cause
  )
    chain.push(cause);
  for (const cause of chain) {
    if (cause instanceof McpServiceError)
      return { code: cause.code, status: errorStatus[cause.code] };
    if (
      'code' in cause &&
      ['authentication_required', 'authentication_failed'].includes(
        String(cause.code),
      )
    )
      return { code: 'MCP_AUTHENTICATION_REQUIRED', status: 401 };
    if (
      'code' in cause &&
      [
        'authorization_denied',
        'tenant_context_invalid',
        'portal_account_mismatch',
      ].includes(String(cause.code))
    )
      return { code: 'MCP_AUTHORIZATION_DENIED', status: 403 };
    if (cause instanceof SyntaxError || cause.name === 'ZodError')
      return { code: 'MCP_INVALID_REQUEST', status: 400 };
  }
  if (chain.some((cause) => 'code' in cause && cause.code === '23505'))
    return { code: 'MCP_CONNECTION_CHANGED', status: 409 };
  // All transaction failures, including 40P01/55P03/40001/57014,
  // are reported without forwarding PG statements, parameters or nesting.
  return { code: 'MCP_TEMPORARILY_UNAVAILABLE', status: 503 };
}

const errorStatus: Record<McpServiceErrorCode, number> = {
  MCP_INVALID_REQUEST: 400,
  MCP_AUTHENTICATION_REQUIRED: 401,
  MCP_AUTHORIZATION_DENIED: 403,
  MCP_PROVIDER_NOT_CONFIGURED: 403,
  MCP_EMPLOYEE_NOT_FOUND: 404,
  MCP_CONNECTION_REQUIRED: 409,
  MCP_OAUTH_ATTEMPT_INVALID: 400,
  MCP_CONNECTION_CHANGED: 409,
  MCP_PROVIDER_UNAVAILABLE: 502,
  MCP_REAUTHORIZATION_REQUIRED: 409,
  MCP_REFRESH_IN_PROGRESS: 503,
  MCP_TEMPORARILY_UNAVAILABLE: 503,
};

export type McpServiceScope = ReturnType<typeof mcpServiceScope>;
export type McpServiceAppScope = McpServiceScope & { appKey: McpServiceAppKey };
export function mcpServiceScope(context: RequestContext) {
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    !context.workspaceId
  )
    throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  return {
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    personId: context.actor.id,
    loginSessionId: context.sessionId,
  };
}

export function subjectFilter(sql: Sql, scope: McpServiceScope) {
  return sql`organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
    and person_id=${scope.personId}`;
}

export function appFilter(sql: Sql, scope: McpServiceAppScope) {
  return sql`${subjectFilter(sql, scope)} and app_key=${scope.appKey}`;
}

type Sql = postgres.Sql | postgres.TransactionSql;
export type Envelope = { iv: string; tag: string; ciphertext: string };
export type McpOAuthAppBinding = { appId: string; revision: number };
export type McpOAuthProvider = 'feishu' | 'composio';
export const mcpOAuthProvider = (app: McpServiceAppKey): McpOAuthProvider =>
  app === 'feishu' ? 'feishu' : 'composio';

export function mcpOAuthCallbackPath(provider: McpOAuthProvider) {
  return `/api/v1/mcp/oauth/${provider}/callback`;
}

export async function withMcpServiceWrite<T>(
  context: RequestContext,
  sql: postgres.Sql,
  run: (tx: postgres.TransactionSql, scope: McpServiceScope) => Promise<T>,
): Promise<T> {
  const scope = mcpServiceScope(context);
  return sql.begin(async (tx) => {
    await tx`select set_config('lock_timeout', '500ms', true),
      set_config('statement_timeout', '2000ms', true)`;
    // Existing identity locks precede assignments, instances, OAuth config,
    // the connection, and finally its attempts or exclusions.
    const principal = await readContentPrincipal(context, tx, true);
    if (!principal?.writable)
      throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
    return run(tx, scope);
  }) as Promise<T>;
}

export const mcpDatabase = getDatabase;
