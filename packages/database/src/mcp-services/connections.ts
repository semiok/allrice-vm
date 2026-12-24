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
  mcpServiceScope,
  subjectFilter,
  withMcpServiceWrite,
  type Envelope,
  type McpOAuthAppBinding,
  type McpServiceAppScope,
} from './common.ts';
import { isBplabsFeishuOrganization } from './organization-apps.ts';

export type PublicConnection = {
  status: 'active' | 'expired' | 'revoked';
  external_account_label: string | null;
  oauth_app_id: string | null;
  oauth_app_revision: number | null;
  refresh_unconfirmed: boolean;
  refresh_lease_until: Date | null;
};

export type McpConnectionRow = PublicConnection & {
  app_key: McpServiceAppKey;
  connection_generation: number;
  credential_revision: number;
  composio_connected_account_id: string | null;
  encrypted_credentials: Envelope | null;
  refresh_lease_id: string | null;
};

export function connectionStatus(
  connection: PublicConnection | null,
  app: McpServiceAppKey,
  feishu: McpOAuthAppBinding | null = null,
): McpServiceStatus {
  if (!connection) return 'not_connected';
  if (connection.status === 'revoked') return 'revoked';
  if (
    app === 'feishu' &&
    (connection.oauth_app_id !== feishu?.appId ||
      connection.oauth_app_revision !== feishu?.revision ||
      (connection.refresh_unconfirmed &&
        (!connection.refresh_lease_until ||
          connection.refresh_lease_until.getTime() <= Date.now())))
  )
    return 'expired';
  return connection.status;
}

export async function readMcpServiceDirectory(
  context: RequestContext,
  sql = mcpDatabase(),
) {
  const scope = mcpServiceScope(context);
  const rows = await sql<
    (PublicConnection & {
      app_key: McpServiceAppKey | null;
      slug: string;
      feishu_configured: boolean | null;
    })[]
  >`
    select o.slug, (f.enabled and f.app_id is not null and f.encrypted_app_secret is not null)
        as feishu_configured,
      c.app_key, c.status, c.external_account_label, c.oauth_app_id, c.oauth_app_revision,
      c.refresh_unconfirmed, c.refresh_lease_until
    from allrice_organizations o
    left join allrice_organization_oauth_apps f on f.organization_id=o.id and f.provider='feishu'
    left join (
      select app_key, status, external_account_label, oauth_app_id, oauth_app_revision,
        refresh_unconfirmed, refresh_lease_until
      from allrice_user_mcp_connections where ${subjectFilter(sql, scope)}
    ) c on true
    where o.id=${scope.organizationId} and o.archived_at is null`;
  const organization = rows[0];
  return {
    probeFeishu:
      !!organization &&
      (organization.feishu_configured ??
        isBplabsFeishuOrganization(scope.organizationId, organization.slug)),
    connections: rows,
  };
}

export function projectMcpServiceDirectory(
  directory: Awaited<ReturnType<typeof readMcpServiceDirectory>>,
  feishu: McpOAuthAppBinding | null,
) {
  const connections = new Map(
    directory.connections.map((row) => [row.app_key, row]),
  );
  return McpServiceDirectoryResponseSchema.parse({
    services: mcpServiceCatalog
      .filter(({ appKey }) => appKey !== 'feishu' || feishu)
      .map((metadata) => {
        const row = connections.get(metadata.appKey);
        const status = connectionStatus(row ?? null, metadata.appKey, feishu);
        return {
          ...metadata,
          status,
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
    select * from allrice_user_mcp_connections where ${appFilter(sql, scope)}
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

export async function revokeMcpConnection(
  context: RequestContext,
  appKey: McpServiceAppKey,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    const connection = await readMcpConnection(tx, scope, true);
    if (!connection) return null;
    await tx`update allrice_user_mcp_connections set
      status='revoked', connection_generation=connection_generation + 1,
      credential_revision=credential_revision + 1,
      external_account_label=null, encrypted_credentials=null,
      refresh_lease_id=null, refresh_lease_until=null, refresh_unconfirmed=false,
      updated_at=clock_timestamp()
      where ${appFilter(tx, scope)}`;
    await tx`delete from allrice_user_mcp_oauth_attempts where ${appFilter(tx, scope)}`;
    // Keep the exact remote account on the revoked row until DELETE is confirmed.
    return connection.composio_connected_account_id;
  });
}

export async function confirmMcpRemoteRemoval(
  context: RequestContext,
  appKey: McpServiceAppKey,
  accountId: string,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey };
    await tx`update allrice_user_mcp_connections set
      composio_connected_account_id=null, updated_at=clock_timestamp()
      where ${appFilter(tx, scope)} and status='revoked'
        and composio_connected_account_id=${accountId}`;
  });
}
