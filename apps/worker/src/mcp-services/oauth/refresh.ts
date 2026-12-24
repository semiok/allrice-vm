import { feishuToolGrants } from '../providers/feishu-scopes.js';
import { addAbortListener } from 'node:events';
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

const refreshAdvanceMs = 30_000;
type Refreshed = ReturnType<typeof decryptFeishuCredentials> & {
  credentialRevision: number;
};
const refreshing = new WeakMap<
  ReturnType<typeof mcpDatabase>,
  Map<string, Promise<Refreshed>>
>();

function waitForRefresh(settlement: Promise<Refreshed>, signal: AbortSignal) {
  signal.throwIfAborted();
  let listener!: ReturnType<typeof addAbortListener>;
  const stopped = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  return Promise.race([settlement, stopped]).finally(() =>
    listener[Symbol.dispose](),
  );
}

export async function refreshFeishuCredentials(
  context: RequestContext,
  binding: OrganizationFeishuApp,
  provider: ReturnType<typeof createFeishuOAuth>,
  signal: AbortSignal,
  lifetime: AbortSignal,
  sql = mcpDatabase(),
  expected?: NonNullable<Awaited<ReturnType<typeof readMcpConnection>>>,
) {
  signal.throwIfAborted();
  const scope = { ...mcpServiceScope(context), appKey: 'feishu' as const };
  const row = expected ?? (await readMcpConnection(sql, scope));
  if (
    !row ||
    row.status !== 'active' ||
    !row.encrypted_credentials ||
    row.oauth_app_id !== binding.appId ||
    row.oauth_app_revision !== binding.revision
  )
    throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');

  const version = {
    generation: row.connection_generation,
    credentialRevision: row.credential_revision,
    binding,
  };
  const read = decryptFeishuCredentials(
    row.encrypted_credentials,
    binding.key,
    scope,
    version,
  );
  const now = Date.now();
  signal.throwIfAborted();
  if (read.accessExpiresAt > now + refreshAdvanceMs && !row.refresh_unconfirmed)
    return { ...read, credentialRevision: version.credentialRevision };
  if (read.refreshExpiresAt <= now && !row.refresh_unconfirmed) {
    await expireMcpFeishuCredentials(context, version, sql);
    throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');
  }
  signal.throwIfAborted();
  let pending = refreshing.get(sql);
  if (!pending) refreshing.set(sql, (pending = new Map()));
  const identity = JSON.stringify([
    scope.organizationId,
    scope.workspaceId,
    scope.personId,
    binding.appId,
    binding.revision,
    version.generation,
    version.credentialRevision,
  ]);
  const existing = pending.get(identity);
  if (existing) return waitForRefresh(existing, signal);

  // Once claimed, the rotating token is owned by the Worker. Caller
  // cancellation stops delivery, while the Worker still persists the result.
  const settlement: Promise<Refreshed> = (async () => {
    lifetime.throwIfAborted();
    const current = await readMcpConnection(sql, scope);
    if (
      current?.status !== 'active' ||
      !current.encrypted_credentials ||
      current.connection_generation !== version.generation ||
      current.oauth_app_id !== binding.appId ||
      current.oauth_app_revision !== binding.revision
    )
      throw new McpServiceError('MCP_CONNECTION_CHANGED');
    if (current.credential_revision !== version.credentialRevision) {
      if (current.refresh_unconfirmed)
        throw new McpServiceError('MCP_REFRESH_IN_PROGRESS');
      return {
        ...decryptFeishuCredentials(
          current.encrypted_credentials,
          binding.key,
          scope,
          {
            ...version,
            credentialRevision: current.credential_revision,
          },
        ),
        credentialRevision: current.credential_revision,
      };
    }
    const lease = await claimMcpFeishuRefresh(context, version, sql);
    let next;
    try {
      next = await provider.refresh(
        binding,
        read.refreshToken,
        AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]),
      );
    } catch {
      // The durable lease remains fenced if the failure cannot be settled.
      await settleMcpFeishuRefresh(context, lease, null, sql);
      throw new McpServiceError('MCP_REAUTHORIZATION_REQUIRED');
    }
    const nextRevision = version.credentialRevision + 1;
    const envelope = encryptFeishuCredentials(next, binding.key, scope, {
      ...version,
      credentialRevision: nextRevision,
    });
    try {
      await settleMcpFeishuRefresh(
        context,
        lease,
        { envelope, tools: feishuToolGrants(next.scope) },
        sql,
      );
    } catch (error) {
      // The exact ciphertext witnesses a commit whose acknowledgement was lost.
      const current = await readMcpConnection(sql, scope);
      if (
        current?.status !== 'active' ||
        current.connection_generation !== version.generation ||
        current.credential_revision !== nextRevision ||
        current.oauth_app_id !== binding.appId ||
        current.oauth_app_revision !== binding.revision ||
        current.refresh_unconfirmed ||
        current.encrypted_credentials?.iv !== envelope.iv
      )
        throw error;
    }
    return { ...next, credentialRevision: nextRevision };
  })();

  pending.set(identity, settlement);
  void settlement.finally(() => pending.delete(identity)).catch(() => {});
  return waitForRefresh(settlement, signal);
}
