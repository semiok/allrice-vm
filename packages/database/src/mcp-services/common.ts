import { accountDisabledCode, type RequestContext } from '@allrice/contracts';
import type {
  McpServiceAppKey,
  McpServiceErrorCode,
} from '@allrice/contracts/mcp-services';
import type postgres from 'postgres';
import { readContentPrincipal } from '../content-maintenance.ts';
import { getDatabase } from '../core/client.ts';
import { withRetryableTransaction } from '../core/transaction-retries.ts';
import { IdentityError } from '../identity.ts';

export class McpServiceError extends Error {
  constructor(public readonly code: McpServiceErrorCode) {
    super(code);
  }
}

function errorChain(error: unknown) {
  const chain: Error[] = [];
  for (
    let cause = error;
    cause instanceof Error && !chain.includes(cause);
    cause = cause.cause
  )
    chain.push(cause);
  return chain;
}

export function isConfirmedMcpPublicationRollback(error: unknown) {
  return errorChain(error).some(
    (cause) =>
      cause instanceof McpServiceError ||
      ('code' in cause &&
        ['40P01', '55P03', '40001', '57014', '23505', '23514'].includes(
          String(cause.code),
        )),
  );
}

export function mcpServiceProblem(error: unknown): {
  code: McpServiceErrorCode;
  status: number;
  loginSessionId?: string | undefined;
} {
  const chain = errorChain(error);
  const frozen = chain.find(
    (cause): cause is IdentityError =>
      cause instanceof IdentityError && cause.code === 'account_disabled',
  );
  if (frozen)
    return {
      code: accountDisabledCode,
      status: 403,
      loginSessionId: frozen.loginSessionId,
    };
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
  ACCOUNT_DISABLED: 403,
  MCP_INVALID_REQUEST: 400,
  MCP_AUTHENTICATION_REQUIRED: 401,
  MCP_AUTHORIZATION_DENIED: 403,
  MCP_PROVIDER_NOT_CONFIGURED: 403,
  MCP_EMPLOYEE_NOT_FOUND: 404,
  MCP_CONNECTION_REQUIRED: 409,
  MCP_OAUTH_ATTEMPT_INVALID: 400,
  MCP_CONNECTION_CHANGED: 409,
  MCP_RECEIPT_NOT_READY: 409,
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

// Keep current subject access and protected data in the same read snapshot.
export function liveMcpServiceSubject(
  sql: Sql,
  scope: McpServiceScope,
  workspace = sql`${scope.workspaceId}`,
) {
  return sql`exists (
    select 1 from allrice_sessions s
    join allrice_users u on u.id=s.user_id and u.status='active'
    join allrice_organizations org on org.id=${scope.organizationId} and org.archived_at is null
    join allrice_workspaces w on w.organization_id=${scope.organizationId}
      and w.id=${workspace} and w.archived_at is null
    where s.id=${scope.loginSessionId} and s.user_id=${scope.personId}
      and s.revoked_at is null and s.expires_at > clock_timestamp()
      and exists (
        select 1 from allrice_memberships m where m.organization_id=w.organization_id
          and m.user_id=u.id and m.active and (m.workspace_id is null or m.workspace_id=w.id)
      )
  )`;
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
  options?: {
    retrySite: string;
    requireCurrentLogin?: false;
    requireWritableMembership?: false;
  },
): Promise<T> {
  const scope = mcpServiceScope(context);
  return withMcpServiceTransaction(
    sql,
    async (tx) => {
      // Existing identity locks precede assignments, instances, OAuth config,
      // the connection, and finally its attempts or exclusions.
      // A claimed credential rotation belongs to the person/workspace. Only
      // settlement may use the lease after the original login ends.
      const identity =
        options?.requireCurrentLogin === false
          ? {
              actor: context.actor,
              organizationId: context.organizationId,
              workspaceId: context.workspaceId,
            }
          : context;
      const principal = await readContentPrincipal(identity, tx, true);
      if (
        !principal ||
        (options?.requireWritableMembership !== false && !principal.writable)
      )
        throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
      return run(tx, scope);
    },
    options?.retrySite,
  );
}

export function withMcpServiceTransaction<T>(
  sql: postgres.Sql,
  run: (tx: postgres.TransactionSql) => Promise<T>,
  retrySite?: string,
): Promise<T> {
  const transaction = async (tx: postgres.TransactionSql) => {
    await tx`select set_config('lock_timeout', '500ms', true),
      set_config('statement_timeout', '2000ms', true)`;
    return run(tx);
  };
  return retrySite
    ? withRetryableTransaction(sql, transaction, { site: retrySite })
    : (sql.begin(transaction) as Promise<T>);
}

export const mcpDatabase = getDatabase;
