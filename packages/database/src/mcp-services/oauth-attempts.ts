import { createHash, randomUUID } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type postgres from 'postgres';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import {
  appFilter,
  liveMcpServiceSubject,
  mcpDatabase,
  mcpOAuthProvider,
  mcpServiceScope,
  McpServiceError,
  withMcpServiceWrite,
  withMcpServiceTransaction,
  type Envelope,
  type McpOAuthAppBinding,
  type McpOAuthProvider,
  type McpServiceAppScope,
} from './common.ts';
import {
  lockOrCreateMcpConnection,
  lockMcpServiceReadRows,
  readMcpConnection,
  retireMcpOAuthAttempt,
} from './connections.ts';
import {
  bplabsFeishuOrganizationId,
  lockFeishuApp,
} from './organization-apps.ts';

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
  claim_id: string | null;
  terminal_status: 'cancelled' | 'failed' | null;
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
    const pending = await retireMcpOAuthAttempt(tx, scope);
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
    return {
      attempt: attempt!,
      pending: pending ?? connection.composio_cleanup_account_ids,
    };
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
    if (
      !connection ||
      accountId === connection.composio_connected_account_id ||
      connection.composio_cleanup_account_ids.includes(accountId)
    )
      throw new McpServiceError('MCP_CONNECTION_CHANGED');
    const [updated] = await tx<{ expires_at: Date }[]>`
      update allrice_user_mcp_oauth_attempts
      set composio_connected_account_id=${accountId}, expires_at=least(expires_at, ${expiresAt})
      where ${appFilter(tx, scope)} and state_hash=${stateHash}
        and login_session_id=${scope.loginSessionId}
        and target_connection_generation=${connection.connection_generation + 1}
        and expires_at > clock_timestamp() and ${expiresAt} > clock_timestamp()
        and composio_connected_account_id is null and claim_id is null
      returning expires_at`;
    if (!updated) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    return updated.expires_at;
  });
}

async function rememberHostedRemoval(
  tx: postgres.TransactionSql,
  scope: McpServiceAppScope,
  accountId: string,
) {
  await tx`update allrice_user_mcp_connections set
    composio_cleanup_account_ids=array_append(composio_cleanup_account_ids, ${accountId}),
    updated_at=clock_timestamp()
    where ${appFilter(tx, scope)}
      and composio_connected_account_id is distinct from ${accountId}
      and not (${accountId}=any(composio_cleanup_account_ids))`;
}

export async function retireUnattachedMcpHostedAccount(
  context: RequestContext,
  appKey: McpServiceAppKey,
  accountId: string,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(
    context,
    sql,
    async (tx, subject) => {
      const scope = { ...subject, appKey };
      const current = await readMcpConnection(tx, scope, true);
      if (!current || current.composio_connected_account_id === accountId)
        return;
      const [attached] = await tx`select 1 from allrice_user_mcp_oauth_attempts
      where ${appFilter(tx, scope)} and composio_connected_account_id=${accountId}`;
      if (!attached) await rememberHostedRemoval(tx, scope, accountId);
    },
    {
      retrySite: 'mcp-services.hosted-link-retire',
      requireCurrentLogin: false,
      requireWritableMembership: false,
    },
  );
}

function retainedOAuthAttempt(sql: postgres.Sql) {
  return sql`(a.expires_at > clock_timestamp() or (a.claim_id is not null and a.terminal_status is null
    and a.target_connection_generation > c.connection_generation))`;
}

/** The opaque state selects saved origins and routing scope. Expiry closes
 * admission. An accepted claim can still be checked with the original live
 * login until it is superseded, without reissuing the authorization code. */
export async function readMcpOAuthReturn(
  provider: McpOAuthProvider,
  stateHash: string,
  sql = mcpDatabase(),
) {
  const [row] = await sql<
    {
      organization_id: string;
      workspace_id: string;
      person_id: string;
      login_session_id: string;
      app_key: McpServiceAppKey;
      callback_origin: string;
      redirect_origin: string;
      remaining_ms: number;
      expires_at: Date;
    }[]
  >`
    select a.organization_id, a.workspace_id, a.person_id, a.login_session_id, a.app_key,
      a.callback_origin, a.redirect_origin, a.expires_at,
      (1000 * extract(epoch from (a.expires_at - clock_timestamp())))::float8 as remaining_ms
    from allrice_user_mcp_oauth_attempts a
    join allrice_user_mcp_connections c using (organization_id, workspace_id, person_id, app_key)
    where a.state_hash=${stateHash} and ${retainedOAuthAttempt(sql)}`;
  if (!row || mcpOAuthProvider(row.app_key) !== provider)
    throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
  return row;
}

export async function requireMcpOAuthLinkForPublication(
  tx: postgres.TransactionSql,
  context: RequestContext,
  appKey: McpServiceAppKey,
  stateHash: string,
  origin: string,
) {
  const scope = { ...mcpServiceScope(context), appKey };
  await lockMcpServiceReadRows(tx, scope, appKey);
  const started = performance.now();
  const [saved] = await tx<
    { feishu_allowed: boolean; remaining_ms: number }[]
  >`select
    (1000 * extract(epoch from (a.expires_at - clock_timestamp())))::float8 as remaining_ms,
    case when f.provider is null then a.oauth_app_revision=0
        and o.id=${bplabsFeishuOrganizationId} and o.slug='bplabs'
      else f.enabled and f.encrypted_app_secret is not null and f.app_id=a.oauth_app_id
        and f.revision=a.oauth_app_revision end as feishu_allowed
    from allrice_user_mcp_oauth_attempts a
    join allrice_user_mcp_connections c using (organization_id, workspace_id, person_id, app_key)
    join allrice_organizations o on o.id=a.organization_id
    left join allrice_organization_oauth_apps f on f.organization_id=o.id and f.provider='feishu'
    where a.state_hash=${stateHash} and a.organization_id=${scope.organizationId}
      and a.workspace_id=${scope.workspaceId} and a.person_id=${scope.personId} and a.app_key=${appKey}
      and a.login_session_id=${scope.loginSessionId} and a.redirect_origin=${origin}
      and a.claim_id is null and a.target_connection_generation=c.connection_generation + 1
      and a.expires_at > clock_timestamp()
    for share of a`;
  if (!saved) throw new McpServiceError('MCP_CONNECTION_CHANGED');
  if (appKey === 'feishu' && !saved.feishu_allowed)
    throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
  return () => {
    if (performance.now() >= started + saved.remaining_ms)
      throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
  };
}

type TimedAttempt = OAuthAttempt & { remaining_ms: number };

export async function claimMcpOAuthAttempt(
  context: RequestContext,
  input: {
    appKey: McpServiceAppKey;
    binding: McpOAuthAppBinding;
    stateHash: string;
    origin: string;
    cancelled: boolean;
    accountId?: string | undefined;
    portalPublishBefore?: number | undefined;
  },
  sql = mcpDatabase(),
) {
  const {
    appKey,
    binding,
    stateHash,
    origin,
    cancelled,
    accountId,
    portalPublishBefore = Infinity,
  } = input;
  const claimId = randomUUID();
  try {
    const { attempt, dispatchBefore } = await withMcpServiceWrite(
      context,
      sql,
      async (tx, subject) => {
        const scope = { ...subject, appKey };
        if (appKey === 'feishu')
          await lockFeishuApp(tx, scope.organizationId, binding);
        const connection = await readMcpConnection(tx, scope, true);
        if (!connection) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        const started = performance.now();
        if (started >= portalPublishBefore)
          throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        const [claimed] = await tx<TimedAttempt[]>`
          update allrice_user_mcp_oauth_attempts a set claim_id=${claimId}, terminal_status=${cancelled ? 'cancelled' : null}
          from allrice_sessions s
          where a.state_hash=${stateHash} and ${appFilter(tx, scope)}
            and a.login_session_id=${scope.loginSessionId} and a.redirect_origin=${origin}
            and s.id=a.login_session_id and s.user_id=${scope.personId} and s.revoked_at is null
            and a.oauth_app_id=${binding.appId} and a.oauth_app_revision=${binding.revision}
            and a.target_connection_generation=${connection.connection_generation + 1}
            and a.claim_id is null and least(s.expires_at, a.expires_at) > clock_timestamp()
            and (a.app_key='feishu' or ${cancelled} or a.composio_connected_account_id=${accountId ?? null})
          returning a.*, (1000 * extract(epoch from (least(s.expires_at, a.expires_at) - clock_timestamp())))::float8 as remaining_ms`;
        if (!claimed || performance.now() >= portalPublishBefore)
          throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        return {
          attempt: claimed,
          dispatchBefore: Math.min(
            portalPublishBefore,
            started + claimed.remaining_ms,
          ),
        };
      },
      { retrySite: 'mcp-services.oauth-claim' },
    );
    if (attempt.terminal_status === 'cancelled')
      return { result: 'cancelled' as const, acceptedCancellation: true };
    return { attempt, dispatchBefore };
  } catch (error) {
    const started = performance.now();
    const receipt = await readClaimedMcpOAuthAttempt(
      context,
      appKey,
      stateHash,
      origin,
      sql,
    );
    if (
      !receipt ||
      (appKey !== 'feishu' &&
        !cancelled &&
        receipt.composio_connected_account_id !== accountId)
    )
      throw error;
    const result = attemptOutcome(receipt);
    const sameClaim = receipt.claim_id === claimId;
    // Only this invocation can prove it owned the committed claim and has
    // sent no provider request yet. A different invocation can only read it.
    if (
      result === 'pending' &&
      sameClaim &&
      receipt.oauth_app_id === binding.appId &&
      receipt.oauth_app_revision === binding.revision
    )
      return {
        attempt: receipt,
        dispatchBefore: Math.min(
          portalPublishBefore,
          started + receipt.remaining_ms,
        ),
      };
    return {
      result,
      acceptedCancellation: result === 'cancelled' && sameClaim,
    };
  }
}

export async function publishMcpOAuthConnection(
  context: RequestContext,
  appKey: McpServiceAppKey,
  binding: McpOAuthAppBinding,
  stateHash: string,
  claimId: string,
  publish: { label: string } & (
    | {
        sealCredentials: (credentialRevision: number) => Envelope;
        accountId?: never;
        feishuToolGrants?: string[];
      }
    | { accountId: string; sealCredentials?: never; feishuToolGrants?: never }
  ),
  sql = mcpDatabase(),
  portalPublishBefore = Infinity,
) {
  return withMcpServiceWrite(
    context,
    sql,
    async (tx, subject) => {
      const scope = { ...subject, appKey };
      if (appKey === 'feishu')
        await lockFeishuApp(tx, scope.organizationId, binding);
      const connection = await readMcpConnection(tx, scope, true);
      if (!connection) throw new McpServiceError('MCP_CONNECTION_CHANGED');
      // Keep the claimed binding as a receipt until expiry or supersession.
      // Matching the live generation against the claimed target proves publication.
      const [claimed] =
        await tx`select state_hash from allrice_user_mcp_oauth_attempts
      where state_hash=${stateHash} and ${appFilter(tx, scope)} and login_session_id=${scope.loginSessionId}
        and claim_id=${claimId} and terminal_status is null and expires_at > clock_timestamp()
        and target_connection_generation=${connection.connection_generation + 1}
        and oauth_app_id=${binding.appId} and oauth_app_revision=${binding.revision}
        and composio_connected_account_id is not distinct from ${publish.accountId ?? null}
      for update`;
      if (!claimed) throw new McpServiceError('MCP_CONNECTION_CHANGED');
      // Sealing is local CPU work after the CAS. A refresh can advance the
      // previous generation's credential revision while OAuth is in flight.
      const envelope = publish.sealCredentials?.(
        connection.credential_revision + 1,
      );
      // The portal window belongs to the Worker clock. The database validates
      // the login and persisted attempt on its own clock.
      if (performance.now() >= portalPublishBefore)
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
      const [published] = await tx<
        { composio_cleanup_account_ids: string[] }[]
      >`update allrice_user_mcp_connections set
      status='active', connection_generation=connection_generation + 1,
      credential_revision=credential_revision + 1, external_account_label=${publish.label},
      composio_cleanup_account_ids=case when composio_connected_account_id is null
        then composio_cleanup_account_ids else array_append(composio_cleanup_account_ids, composio_connected_account_id) end,
      composio_connected_account_id=${publish.accountId ?? null},
      oauth_app_id=${binding.appId}, oauth_app_revision=${binding.revision},
      encrypted_credentials=${envelope ? tx.json(envelope) : null},
      feishu_tool_grants=${publish.feishuToolGrants ?? []}::text[],
      refresh_lease_id=null, refresh_lease_until=null, refresh_unconfirmed=false,
      updated_at=clock_timestamp()
      where ${appFilter(tx, scope)} and exists (
        select 1 from allrice_user_mcp_oauth_attempts a
        join allrice_sessions s on s.id=a.login_session_id
        where a.state_hash=${stateHash} and a.claim_id=${claimId} and a.login_session_id=${scope.loginSessionId}
          and s.user_id=${scope.personId} and s.revoked_at is null
          and least(s.expires_at, a.expires_at) > clock_timestamp()
      ) returning composio_cleanup_account_ids`;
      if (!published || performance.now() >= portalPublishBefore)
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
      return published.composio_cleanup_account_ids;
    },
    { retrySite: 'mcp-services.oauth-publish' },
  );
}

type ClaimedAttempt = TimedAttempt & { completed: boolean };

async function readClaimedMcpOAuthAttempt(
  context: RequestContext,
  appKey: McpServiceAppKey,
  stateHash: string,
  origin: string,
  sql: ReturnType<typeof mcpDatabase>,
) {
  const scope = { ...mcpServiceScope(context), appKey };
  const [receipt] = await sql<ClaimedAttempt[]>`
    select a.*,
      (1000 * extract(epoch from (least(s.expires_at, a.expires_at) - clock_timestamp())))::float8 as remaining_ms,
      c.connection_generation=a.target_connection_generation
      and c.status in ('active', 'expired')
      and c.oauth_app_id=a.oauth_app_id and c.oauth_app_revision=a.oauth_app_revision
      and c.composio_connected_account_id is not distinct from a.composio_connected_account_id
      as completed
    from allrice_user_mcp_oauth_attempts a
    join allrice_user_mcp_connections c using (organization_id, workspace_id, person_id, app_key)
    join allrice_sessions s on s.id=a.login_session_id
    where a.state_hash=${stateHash} and a.organization_id=${scope.organizationId}
      and a.workspace_id=${scope.workspaceId} and a.person_id=${scope.personId} and a.app_key=${appKey}
      and a.login_session_id=${scope.loginSessionId} and a.redirect_origin=${origin}
      and a.claim_id is not null and ${retainedOAuthAttempt(sql)}
      and ${liveMcpServiceSubject(sql, scope)}`;
  return receipt;
}

export async function failMcpOAuthAttempt(
  context: RequestContext,
  appKey: McpServiceAppKey,
  stateHash: string,
  claimId: string,
  sql = mcpDatabase(),
) {
  const scope = { ...mcpServiceScope(context), appKey };
  // Only the worker that obtained this unique claim can settle a known
  // failure. This transaction touches only the attempt. It can record the
  // outcome even while a connection update is blocked or the login ends.
  await withMcpServiceTransaction(
    sql,
    async (tx) => {
      await tx`update allrice_user_mcp_oauth_attempts set terminal_status='failed'
      where ${appFilter(tx, scope)} and state_hash=${stateHash}
        and claim_id=${claimId} and login_session_id=${scope.loginSessionId}
        and terminal_status is null`;
    },
    'mcp-services.oauth-fail',
  );
}

function attemptOutcome(
  attempt: ClaimedAttempt,
): 'completed' | 'cancelled' | 'pending' | 'failed' {
  return (
    attempt.terminal_status ??
    (attempt.completed && attempt.remaining_ms > 0 ? 'completed' : 'pending')
  );
}

export async function readMcpOAuthPublication(
  context: RequestContext,
  appKey: McpServiceAppKey,
  stateHash: string,
  origin: string,
  sql = mcpDatabase(),
) {
  const receipt = await readClaimedMcpOAuthAttempt(
    context,
    appKey,
    stateHash,
    origin,
    sql,
  );
  return receipt ? attemptOutcome(receipt) : null;
}
