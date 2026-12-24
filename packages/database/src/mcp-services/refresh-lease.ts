import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { RequestContext } from '@allrice/contracts';
import {
  appFilter,
  mcpDatabase,
  McpServiceError,
  withMcpServiceWrite,
  type Envelope,
  type McpOAuthAppBinding,
} from './common.ts';
import { readMcpConnection } from './connections.ts';
import { lockFeishuApp } from './organization-apps.ts';

export type McpFeishuCredentialVersion = {
  generation: number;
  credentialRevision: number;
  binding: McpOAuthAppBinding;
};
export type McpFeishuRefreshLease = McpFeishuCredentialVersion & {
  leaseId: string;
};

export async function claimMcpFeishuRefresh(
  context: RequestContext,
  version: McpFeishuCredentialVersion,
  sql = mcpDatabase(),
): Promise<McpFeishuRefreshLease> {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey: 'feishu' as const };
    await lockFeishuApp(tx, scope.organizationId, version.binding);
    const current = await readMcpConnection(tx, scope, true);
    if (
      !current ||
      current.status !== 'active' ||
      current.connection_generation !== version.generation ||
      current.credential_revision !== version.credentialRevision ||
      current.oauth_app_id !== version.binding.appId ||
      current.oauth_app_revision !== version.binding.revision
    )
      throw new McpServiceError('MCP_CONNECTION_CHANGED');

    if (current.refresh_unconfirmed) {
      throw new McpServiceError(
        current.refresh_lease_live
          ? 'MCP_REFRESH_IN_PROGRESS'
          : 'MCP_REAUTHORIZATION_REQUIRED',
      );
    }
    const leaseId = randomUUID();
    // Arm the uncertainty fence before releasing the transaction to send HTTP.
    // A crash on either side of the send is incapable of reissuing this token.
    await tx`update allrice_user_mcp_connections set refresh_lease_id=${leaseId},
      refresh_lease_until=clock_timestamp() + interval '60 seconds', refresh_unconfirmed=true,
      updated_at=clock_timestamp() where ${appFilter(tx, scope)}`;
    return { ...version, leaseId };
  });
}

function feishuCredentialVersion(
  tx: postgres.TransactionSql,
  version: McpFeishuCredentialVersion,
) {
  return tx`status='active' and connection_generation=${version.generation}
    and credential_revision=${version.credentialRevision} and oauth_app_id=${version.binding.appId}
    and oauth_app_revision=${version.binding.revision}`;
}

export async function expireMcpFeishuCredentials(
  context: RequestContext,
  version: McpFeishuCredentialVersion,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(context, sql, async (tx, subject) => {
    const scope = { ...subject, appKey: 'feishu' as const };
    await lockFeishuApp(tx, scope.organizationId, version.binding);
    const updated = await tx`update allrice_user_mcp_connections set
      status='expired', updated_at=clock_timestamp()
      where ${appFilter(tx, scope)} and ${feishuCredentialVersion(tx, version)}
        and not refresh_unconfirmed`;
    if (!updated.count) throw new McpServiceError('MCP_CONNECTION_CHANGED');
  });
}

export async function settleMcpFeishuRefresh(
  context: RequestContext,
  lease: McpFeishuRefreshLease,
  credentials: { envelope: Envelope; tools: string[] } | null,
  sql = mcpDatabase(),
) {
  return withMcpServiceWrite(
    context,
    sql,
    async (tx, subject) => {
      const scope = { ...subject, appKey: 'feishu' as const };
      await lockFeishuApp(tx, scope.organizationId, lease.binding);
      const outcome = credentials
        ? tx`encrypted_credentials=${tx.json(credentials.envelope)}, credential_revision=credential_revision+1,
        feishu_tool_grants=${credentials.tools}::text[],
        refresh_unconfirmed=false`
        : tx`status='expired', refresh_unconfirmed=true`;
      const updated = await tx`update allrice_user_mcp_connections set
      ${outcome}, refresh_lease_id=null, refresh_lease_until=null, updated_at=clock_timestamp()
      where ${appFilter(tx, scope)} and ${feishuCredentialVersion(tx, lease)}
        and refresh_unconfirmed and refresh_lease_id=${lease.leaseId}`;
      if (!updated.count) throw new McpServiceError('MCP_CONNECTION_CHANGED');
    },
    {
      retrySite: 'mcp-services.feishu-refresh-settle',
      requireCurrentLogin: false,
    },
  );
}
