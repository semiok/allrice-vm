import { createHash } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import {
  appFilter,
  mcpDatabase,
  mcpOAuthProvider,
  McpServiceError,
  withMcpServiceWrite,
  type Envelope,
  type McpOAuthAppBinding,
  type McpOAuthProvider,
} from './common.ts';
import { lockOrCreateMcpConnection, readMcpConnection } from './connections.ts';
import { lockFeishuApp } from './organization-apps.ts';

export function mcpOAuthStateHash(state: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state))
    throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
  return createHash('sha256').update(state).digest('hex');
}

type OAuthAttempt = {
  app_key: McpServiceAppKey;
  target_connection_generation: number;
  oauth_app_id: string;
  oauth_app_revision: number;
  callback_origin: string;
  redirect_origin: string;
  encrypted_code_verifier: Envelope | null;
  composio_connected_account_id: string | null;
  expires_at: Date;
};

export async function beginMcpOAuthAttempt(
  context: RequestContext,
  input: {
    appKey: McpServiceAppKey;
    binding: McpOAuthAppBinding;
    stateHash: string;
    redirectOrigin: string;
    callbackOrigin: string;
    encryptedVerifier: Envelope | null;
  },
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey: input.appKey };
    if (input.appKey === 'feishu')
      await lockFeishuApp(tx, scope.organizationId, input.binding);
    const connection = await lockOrCreateMcpConnection(tx, scope);
    // Only the newest attempt can publish. The live connection stays usable.
    await tx`delete from allrice_user_mcp_oauth_attempts where ${appFilter(tx, scope)}`;
    const [attempt] = await tx<OAuthAttempt[]>`
      insert into allrice_user_mcp_oauth_attempts (
        state_hash, organization_id, workspace_id, person_id, login_session_id, app_key,
        target_connection_generation, oauth_app_id, oauth_app_revision,
        redirect_origin, callback_origin, encrypted_code_verifier, expires_at
      ) values (
        ${input.stateHash}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.personId},
        ${scope.loginSessionId}, ${input.appKey}, ${connection.connection_generation + 1},
        ${input.binding.appId}, ${input.binding.revision}, ${input.redirectOrigin}, ${input.callbackOrigin},
        ${input.encryptedVerifier ? tx.json(input.encryptedVerifier) : null},
        clock_timestamp() + interval '10 minutes'
      ) returning *`;
    return attempt!;
  });
}

export async function attachMcpHostedAccount(
  context: RequestContext,
  appKey: McpServiceAppKey,
  stateHash: string,
  accountId: string,
  expiresAt: Date,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    const connection = await readMcpConnection(tx, scope, true);
    // A link must be exclusive to its own attempt. Reusing the stored ID can
    // race a disconnect that is already deleting that remote account.
    if (!connection || accountId === connection.composio_connected_account_id)
      throw new McpServiceError('MCP_CONNECTION_CHANGED');
    const [updated] = await tx<{ expires_at: Date }[]>`
      update allrice_user_mcp_oauth_attempts
      set composio_connected_account_id=${accountId}, expires_at=least(expires_at, ${expiresAt})
      where ${appFilter(tx, scope)} and state_hash=${stateHash}
        and login_session_id=${scope.loginSessionId}
        and target_connection_generation=${connection.connection_generation + 1}
        and expires_at > clock_timestamp() and ${expiresAt} > clock_timestamp()
        and composio_connected_account_id is null and claimed_at is null
      returning expires_at`;
    if (!updated) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    return updated.expires_at;
  });
}

/** Public relay projection. The opaque state only selects previously saved
 * origins and routing scope. Consumption requires the original live login. */
export async function readMcpOAuthReturn(
  provider: McpOAuthProvider,
  stateHash: string,
  sql = mcpDatabase(),
) {
  const [row] = await sql<
    {
      organization_id: string;
      workspace_id: string;
      app_key: McpServiceAppKey;
      callback_origin: string;
      redirect_origin: string;
    }[]
  >`
    select organization_id, workspace_id, app_key, callback_origin, redirect_origin
    from allrice_user_mcp_oauth_attempts
    where state_hash=${stateHash} and expires_at > clock_timestamp() and claimed_at is null`;
  if (!row || mcpOAuthProvider(row.app_key) !== provider)
    throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
  return row;
}

export async function claimMcpOAuthAttempt(
  context: RequestContext,
  appKey: McpServiceAppKey,
  binding: McpOAuthAppBinding,
  stateHash: string,
  origin: string,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    if (appKey === 'feishu')
      await lockFeishuApp(tx, scope.organizationId, binding);
    const connection = await readMcpConnection(tx, scope, true);
    if (!connection) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    const [attempt] = await tx<OAuthAttempt[]>`
      update allrice_user_mcp_oauth_attempts set claimed_at=clock_timestamp()
      where state_hash=${stateHash} and ${appFilter(tx, scope)}
        and login_session_id=${scope.loginSessionId} and redirect_origin=${origin}
        and oauth_app_id=${binding.appId} and oauth_app_revision=${binding.revision}
        and target_connection_generation=${connection.connection_generation + 1}
        and claimed_at is null and expires_at > clock_timestamp()
        and (app_key='feishu' or composio_connected_account_id is not null)
      returning *`;
    if (!attempt) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    return attempt;
  });
}

export async function publishMcpOAuthConnection(
  context: RequestContext,
  appKey: McpServiceAppKey,
  binding: McpOAuthAppBinding,
  stateHash: string,
  publish: { label: string } & (
    | { credentials: Envelope; accountId?: never }
    | { accountId: string; credentials?: never }
  ),
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    if (appKey === 'feishu')
      await lockFeishuApp(tx, scope.organizationId, binding);
    const connection = await readMcpConnection(tx, scope, true);
    if (!connection) throw new McpServiceError('MCP_CONNECTION_CHANGED');
    const consumed = await tx`delete from allrice_user_mcp_oauth_attempts
      where state_hash=${stateHash} and ${appFilter(tx, scope)} and login_session_id=${scope.loginSessionId}
        and claimed_at is not null and expires_at > clock_timestamp()
        and target_connection_generation=${connection.connection_generation + 1}
        and oauth_app_id=${binding.appId} and oauth_app_revision=${binding.revision}
        and composio_connected_account_id is not distinct from ${publish.accountId ?? null}`;
    if (!consumed.count) throw new McpServiceError('MCP_CONNECTION_CHANGED');
    await tx`update allrice_user_mcp_connections set
      status='active', connection_generation=connection_generation + 1,
      credential_revision=credential_revision + 1, external_account_label=${publish.label},
      composio_connected_account_id=${publish.accountId ?? null},
      oauth_app_id=${binding.appId}, oauth_app_revision=${binding.revision},
      encrypted_credentials=${publish.credentials ? tx.json(publish.credentials) : null},
      refresh_lease_id=null, refresh_lease_until=null, refresh_unconfirmed=false,
      updated_at=clock_timestamp()
      where ${appFilter(tx, scope)}`;
    return connection.composio_connected_account_id;
  });
}
