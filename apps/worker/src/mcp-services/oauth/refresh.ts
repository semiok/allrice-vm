import type { RequestContext } from '@allrice/contracts';
import {
  claimMcpFeishuRefresh,
  expireMcpFeishuCredentials,
  mcpDatabase,
  McpServiceError,
  mcpServiceScope,
  readMcpConnection,
  settleMcpFeishuRefresh,
} from '@allrice/database/mcp-services';
import {
  decryptFeishuCredentials,
  encryptFeishuCredentials,
} from '../credentials.js';
import type { OrganizationFeishuApp } from '../organization-feishu.js';
import type { createFeishuOAuth } from './feishu.js';

export async function refreshFeishuCredentials(
  context: RequestContext,
  binding: OrganizationFeishuApp,
  provider: ReturnType<typeof createFeishuOAuth>,
  signal: AbortSignal,
  sql = mcpDatabase(),
) {
  const scope = { ...mcpServiceScope(context), appKey: 'feishu' as const };
  const row = await readMcpConnection(sql, scope);
  if (
    !row ||
    row.status !== 'active' ||
    !row.encrypted_credentials ||
    row.oauth_app_id !== binding.appId ||
    row.oauth_app_revision !== binding.revision
  )
    throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');

  const generation = row.connection_generation;
  const read = decryptFeishuCredentials(
    row.encrypted_credentials,
    binding.key,
    scope,
    generation,
    binding.appId,
  );
  if (read.accessExpiresAt > Date.now() && !row.refresh_unconfirmed)
    return read;
  const version = {
    generation,
    credentialRevision: row.credential_revision,
    binding,
  };
  if (read.refreshExpiresAt <= Date.now() && !row.refresh_unconfirmed) {
    await expireMcpFeishuCredentials(context, version, sql);
    throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');
  }
  signal.throwIfAborted();
  const lease = await claimMcpFeishuRefresh(context, version, sql);

  let next;
  try {
    next = await provider.refresh(
      binding,
      read.refreshToken,
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    );
  } catch {
    // A post-send failure cannot distinguish a consumed refresh token from
    // an unsent request. If settlement also fails, the durable fence remains.
    await settleMcpFeishuRefresh(context, lease, null, sql).catch(() => {});
    throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');
  }
  const envelope = encryptFeishuCredentials(
    next,
    binding.key,
    scope,
    generation,
    binding.appId,
  );
  try {
    await settleMcpFeishuRefresh(context, lease, envelope, sql);
  } catch (error) {
    // Read back the exact ciphertext as a commit witness. A different
    // generation, credential version or lease cannot authorize this result.
    const current = await readMcpConnection(sql, scope);
    if (
      current?.status !== 'active' ||
      current.connection_generation !== generation ||
      current.credential_revision !== row.credential_revision + 1 ||
      current.oauth_app_id !== binding.appId ||
      current.oauth_app_revision !== binding.revision ||
      current.refresh_unconfirmed ||
      current.encrypted_credentials?.iv !== envelope.iv
    )
      throw error;
  }
  return next;
}
