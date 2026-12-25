import type { RequestContext } from '@allrice/contracts';
import {
  McpServiceDirectoryResponseSchema,
  mcpServiceCatalog,
  type McpServiceAppKey,
  type McpServiceStatus,
} from '@allrice/contracts/mcp-services';
import type postgres from 'postgres';
import {
  appFilter,
  mcpDatabase,
  mcpOAuthProvider,
  McpServiceError,
  liveMcpServiceSubject,
  mcpServiceScope,
  subjectFilter,
  withMcpServiceWrite,
  type Envelope,
  type McpOAuthAppBinding,
  type McpServiceAppScope,
  type McpServiceScope,
} from './common.ts';
import { isBplabsFeishuOrganization } from './organization-apps.ts';

export type PublicConnection = {
  connection_generation: number | null;
  status: 'active' | 'expired' | 'revoked';
  external_account_label: string | null;
  oauth_app_id: string | null;
  oauth_app_revision: number | null;
  refresh_unconfirmed: boolean;
  refresh_lease_live: boolean | null;
  feishu_tool_grants: string[] | null;
};

export type McpConnectionRow = PublicConnection & {
  app_key: McpServiceAppKey;
  connection_generation: number;
  credential_revision: number;
  composio_connected_account_id: string | null;
  composio_cleanup_account_ids: string[];
  encrypted_credentials: Envelope | null;
  feishu_tool_grants: string[];
  refresh_lease_id: string | null;
  refresh_lease_until: Date | null;
};

export function connectionStatus(
  connection: PublicConnection | null,
  app: McpServiceAppKey,
  feishu: McpOAuthAppBinding | null = null,
): McpServiceStatus {
  if (!connection || !connection.connection_generation) return 'not_connected';
  if (connection.status === 'revoked') return 'revoked';
  if (
    app === 'feishu' &&
    (connection.oauth_app_id !== feishu?.appId ||
      connection.oauth_app_revision !== feishu?.revision ||
      !connection.feishu_tool_grants?.length ||
      (connection.refresh_unconfirmed && !connection.refresh_lease_live))
  )
    return 'expired';
  return connection.status;
}

type Sql = postgres.Sql | postgres.TransactionSql;

export async function lockMcpServiceReadRows(
  tx: Sql,
  scope: McpServiceScope,
  appKey?: McpServiceAppKey,
) {
  if (!appKey || appKey === 'feishu')
    await tx`select provider from allrice_organization_oauth_apps
      where organization_id=${scope.organizationId} and provider='feishu' for share`;
  await tx`select app_key from allrice_user_mcp_connections where ${subjectFilter(tx, scope)}
    ${appKey ? tx`and app_key=${appKey}` : tx``} order by app_key for share`;
}

function terminalHostedCleanup(sql: Sql) {
  return sql`a.terminal_status is not null and not a.hosted_cleanup_confirmed
    and a.composio_connected_account_id is not null`;
}

function expiredHostedAttempt(sql: Sql) {
  return sql`a.expires_at <= clock_timestamp() and a.terminal_status is null
    and not a.hosted_cleanup_confirmed and a.composio_connected_account_id is not null`;
}

export async function readMcpHostedCleanup(
  sql: Sql,
  scope: McpServiceAppScope,
) {
  const [row] = await sql<{ retired: string[]; terminal: string | null }[]>`
    select c.composio_cleanup_account_ids as retired,
      case when ${terminalHostedCleanup(sql)} then a.composio_connected_account_id end as terminal
    from allrice_user_mcp_connections c
    left join allrice_user_mcp_oauth_attempts a using (organization_id, workspace_id, person_id, app_key)
    where ${appFilter(sql, scope)}`;
  return row
    ? [...new Set([...row.retired, ...(row.terminal ? [row.terminal] : [])])]
    : [];
}

export async function readMcpServiceDirectory(
  context: RequestContext,
  sql: Sql = mcpDatabase(),
) {
  const scope = mcpServiceScope(context);
  const rows = await sql<
    (PublicConnection & {
      app_key: McpServiceAppKey | null;
      slug: string;
      feishu_configured: boolean | null;
      feishu_app_id: string | null;
      feishu_revision: number | null;
      remote_cleanup_pending: boolean | null;
    })[]
  >`
    select o.slug, case when f.provider is not null then
        f.enabled and f.app_id is not null and f.encrypted_app_secret is not null
      end as feishu_configured, f.app_id as feishu_app_id, f.revision as feishu_revision,
      c.app_key, c.status, c.external_account_label, c.oauth_app_id, c.oauth_app_revision,
      c.refresh_unconfirmed, c.refresh_lease_live, c.connection_generation,
      c.feishu_tool_grants, c.remote_cleanup_pending
    from allrice_organizations o
    left join allrice_organization_oauth_apps f on f.organization_id=o.id and f.provider='feishu'
    left join (
      select app_key, status, external_account_label, oauth_app_id, oauth_app_revision,
        refresh_unconfirmed, refresh_lease_until > clock_timestamp() as refresh_lease_live,
        connection_generation, feishu_tool_grants, cardinality(c.composio_cleanup_account_ids) > 0 or exists (
          select 1 from allrice_user_mcp_oauth_attempts a
          where a.organization_id=c.organization_id and a.workspace_id=c.workspace_id
            and a.person_id=c.person_id and a.app_key=c.app_key
            and (${terminalHostedCleanup(sql)} or (c.status='revoked'
              and a.target_connection_generation > c.connection_generation and ${expiredHostedAttempt(sql)}))
        ) as remote_cleanup_pending
      from allrice_user_mcp_connections c where ${subjectFilter(sql, scope)}
    ) c on true
    where o.id=${scope.organizationId} and o.archived_at is null and ${liveMcpServiceSubject(sql, scope)}`;
  const organization = rows[0];
  if (!organization) throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
  return {
    probeFeishu:
      organization.feishu_configured ??
      isBplabsFeishuOrganization(scope.organizationId, organization.slug),
    feishuConfig:
      organization.feishu_revision != null
        ? {
            appId: organization.feishu_app_id,
            revision: organization.feishu_revision,
          }
        : null,
    connections: rows,
  };
}

export async function readMcpServiceDirectoryForPublication(
  context: RequestContext,
  tx: postgres.TransactionSql,
) {
  await lockMcpServiceReadRows(tx, mcpServiceScope(context));
  return readMcpServiceDirectory(context, tx);
}

export function projectMcpServiceDirectory(
  directory: Awaited<ReturnType<typeof readMcpServiceDirectory>>,
  resolved: McpOAuthAppBinding | null,
) {
  const config = directory.feishuConfig;
  const feishu =
    directory.probeFeishu &&
    resolved &&
    (config
      ? config.appId === resolved.appId && config.revision === resolved.revision
      : resolved.revision === 0)
      ? resolved
      : null;
  const connections = new Map(
    directory.connections.map((row) => [row.app_key, row]),
  );
  return McpServiceDirectoryResponseSchema.parse({
    services: mcpServiceCatalog
      .filter(({ appKey }) => appKey !== 'feishu' || feishu)
      .map((metadata) => {
        const row = connections.get(metadata.appKey);
        const generation = row?.connection_generation ?? 0;
        const status = connectionStatus(row ?? null, metadata.appKey, feishu);
        return {
          ...metadata,
          status,
          connectionGeneration: generation,
          remoteCleanupPending: row?.remote_cleanup_pending ?? false,
          externalAccountLabel:
            status === 'active' || status === 'expired'
              ? row?.external_account_label
              : null,
        };
      }),
  });
}

export async function readMcpConnection(
  sql: postgres.Sql | postgres.TransactionSql,
  scope: McpServiceAppScope,
  lock = false,
) {
  const [row] = await sql<McpConnectionRow[]>`
    select *, refresh_lease_until > clock_timestamp() as refresh_lease_live
    from allrice_user_mcp_connections where ${appFilter(sql, scope)}
    ${lock ? sql`for update` : sql``}`;
  return row ?? null;
}

export async function lockOrCreateMcpConnection(
  tx: postgres.TransactionSql,
  scope: McpServiceAppScope,
) {
  // One unique key, the exact subject/app tuple that is locked and re-read.
  await tx`insert into allrice_user_mcp_connections
      (organization_id, workspace_id, person_id, app_key, provider, status)
    values (${scope.organizationId}, ${scope.workspaceId}, ${scope.personId}, ${scope.appKey},
      ${mcpOAuthProvider(scope.appKey)}, 'revoked')
    on conflict do nothing`;
  return (await readMcpConnection(tx, scope, true))!;
}

// The caller holds the connection row lock. A superseded attempt may have
// completed remote OAuth even though it lost the right to publish here.
export async function retireMcpOAuthAttempt(
  tx: postgres.TransactionSql,
  scope: McpServiceAppScope,
  expiredAfterGeneration?: number,
) {
  const expiredOnly =
    expiredAfterGeneration === undefined
      ? tx``
      : tx`and a.target_connection_generation > ${expiredAfterGeneration} and ${expiredHostedAttempt(tx)}`;
  const [updated] = await tx<{ composio_cleanup_account_ids: string[] }[]>`
    with retired as (
      delete from allrice_user_mcp_oauth_attempts a where ${appFilter(tx, scope)} ${expiredOnly}
      returning case when not hosted_cleanup_confirmed then composio_connected_account_id end as account_id
    )
    update allrice_user_mcp_connections set
      composio_cleanup_account_ids=array_append(composio_cleanup_account_ids, retired.account_id),
      updated_at=clock_timestamp()
    from retired where ${appFilter(tx, scope)} and retired.account_id is not null
      and composio_connected_account_id is distinct from retired.account_id
      and not (retired.account_id=any(composio_cleanup_account_ids))
    returning composio_cleanup_account_ids`;
  return updated?.composio_cleanup_account_ids;
}

export async function revokeMcpConnection(
  context: RequestContext,
  appKey: McpServiceAppKey,
  expectedGeneration: number,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    const connection = await readMcpConnection(tx, scope, true);
    const generation = connection?.connection_generation ?? 0;
    if (
      connection?.status === 'revoked' &&
      (generation === expectedGeneration ||
        generation === expectedGeneration + 1)
    ) {
      // A live attempt keeps its generation. An expired Hosted attempt may
      // already have remote authorization, so retire it into the cleanup ledger.
      if (appKey !== 'feishu')
        await retireMcpOAuthAttempt(tx, scope, generation);
      return { generation, pending: await readMcpHostedCleanup(tx, scope) };
    }
    if (generation !== expectedGeneration)
      throw new McpServiceError('MCP_CONNECTION_CHANGED');
    if (!connection) return { generation, pending: [] };

    await retireMcpOAuthAttempt(tx, scope);
    const [revoked] = await tx<
      {
        connection_generation: number;
        composio_cleanup_account_ids: string[];
      }[]
    >`
      update allrice_user_mcp_connections set
        status='revoked', connection_generation=connection_generation + 1,
        credential_revision=credential_revision + 1,
        external_account_label=null, encrypted_credentials=null, feishu_tool_grants='{}'::text[],
        composio_cleanup_account_ids=case when composio_connected_account_id is null
          then composio_cleanup_account_ids else array_append(composio_cleanup_account_ids, composio_connected_account_id) end,
        composio_connected_account_id=null,
        refresh_lease_id=null, refresh_lease_until=null, refresh_unconfirmed=false,
        updated_at=clock_timestamp()
      where ${appFilter(tx, scope)}
      returning connection_generation, composio_cleanup_account_ids`;
    return {
      generation: revoked!.connection_generation,
      pending: revoked!.composio_cleanup_account_ids,
    };
  });
}

export async function confirmMcpRemoteRemoval(
  context: RequestContext,
  appKey: McpServiceAppKey,
  accountIds: string[],
  sql = mcpDatabase(),
) {
  if (!accountIds.length) return;
  return withMcpServiceWrite(
    context,
    sql,
    async (tx, subject) => {
      const scope = { ...subject, appKey };
      await readMcpConnection(tx, scope, true);
      await tx`update allrice_user_mcp_connections set
      composio_cleanup_account_ids=array(
        select id from unnest(composio_cleanup_account_ids) as retired(id)
        where not (id=any(${accountIds}::text[]))),
      updated_at=clock_timestamp()
      where ${appFilter(tx, scope)} and composio_cleanup_account_ids && ${accountIds}::text[]`;
      await tx`update allrice_user_mcp_oauth_attempts a set hosted_cleanup_confirmed=true
      where ${appFilter(tx, scope)} and ${terminalHostedCleanup(tx)}
        and composio_connected_account_id=any(${accountIds}::text[])`;
    },
    {
      retrySite: 'mcp-services.hosted-cleanup-confirm',
      requireCurrentLogin: false,
      requireWritableMembership: false,
    },
  );
}
