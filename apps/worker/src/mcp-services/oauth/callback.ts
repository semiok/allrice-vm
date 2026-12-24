import { randomBytes } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type {
  McpServiceAppKey,
  McpServiceConnectResponse,
  McpServiceDisconnectResponse,
} from '@allrice/contracts/mcp-services';
import {
  attachMcpHostedAccount,
  beginMcpOAuthAttempt,
  claimMcpOAuthAttempt,
  confirmMcpRemoteRemoval,
  mcpDatabase,
  mcpOAuthCallbackPath,
  mcpOAuthProvider,
  mcpOAuthStateHash,
  McpServiceError,
  mcpServiceScope,
  publishMcpOAuthConnection,
  readOrganizationFeishuSettings,
  revokeMcpConnection,
  seal,
  unseal,
} from '@allrice/database/mcp-services';
import { encryptFeishuCredentials, verifierAAD } from '../credentials.js';
import { resolveOrganizationFeishuApp } from '../organization-feishu.js';
import {
  composioUserId,
  createComposioOAuth,
  type HostedApp,
} from './composio.js';
import { createFeishuOAuth, feishuAuthorizationUrl } from './feishu.js';
import { refreshFeishuCredentials } from './refresh.js';

export function createMcpServicesOAuth(
  options: {
    sql?: ReturnType<typeof mcpDatabase>;
    fetchProvider?: typeof fetch;
    configuration?: ReturnType<typeof configuration>;
  } = {},
) {
  const fetchProvider = options.fetchProvider ?? fetch;
  const config = options.configuration ?? configuration();
  const feishu = createFeishuOAuth(fetchProvider);
  const hosted = createComposioOAuth(fetchProvider);
  const db = () => options.sql ?? mcpDatabase();

  async function feishuApp(context: RequestContext) {
    const scope = mcpServiceScope(context);
    return resolveOrganizationFeishuApp(
      await readOrganizationFeishuSettings(db(), scope.organizationId),
      config.feishu,
    );
  }

  async function requireFeishuApp(context: RequestContext) {
    const app = await feishuApp(context);
    if (!app) throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
    return app;
  }

  function hostedConfig(app: HostedApp) {
    const apiKey = config.hosted.apiKey?.trim();
    const entitySecret = config.hosted.entitySecret?.trim();
    const authConfigId = config.hosted.apps[app]?.trim();
    if (!apiKey || !entitySecret || !authConfigId)
      throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
    return { apiKey, entitySecret, authConfigId };
  }

  return {
    async feishuBinding(context: RequestContext) {
      const app = await feishuApp(context);
      return app && { appId: app.appId, revision: app.revision };
    },

    async connect(
      context: RequestContext,
      appKey: McpServiceAppKey,
      redirectOrigin: string,
      signal: AbortSignal,
    ): Promise<McpServiceConnectResponse> {
      const scope = mcpServiceScope(context);
      const state = randomBytes(32).toString('base64url');
      const stateHash = mcpOAuthStateHash(state);
      const callbackOrigin =
        config.callbackOrigin?.trim() ||
        (appKey === 'feishu' && redirectOrigin.startsWith('https:')
          ? 'https://allricevm.bplabs.xyz'
          : redirectOrigin);
      if (!isMcpOAuthOrigin(callbackOrigin))
        throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
      const callback = new URL(
        mcpOAuthCallbackPath(mcpOAuthProvider(appKey)),
        callbackOrigin,
      );
      const attemptInput = {
        appKey,
        stateHash,
        redirectOrigin,
        callbackOrigin,
      };

      if (appKey === 'feishu') {
        const binding = await requireFeishuApp(context);
        const verifier = randomBytes(32).toString('base64url');
        const attempt = await beginMcpOAuthAttempt(
          context,
          {
            ...attemptInput,
            binding,
            encryptedVerifier: seal(
              verifier,
              binding.key,
              verifierAAD(scope, stateHash, binding.appId),
              true,
            ),
          },
          db(),
        );
        return {
          authorizationUrl: feishuAuthorizationUrl(
            binding,
            callback.href,
            state,
            verifier,
          ),
          expiresAt: attempt.expires_at.toISOString(),
        };
      }

      const settings = hostedConfig(appKey);
      await beginMcpOAuthAttempt(
        context,
        {
          ...attemptInput,
          binding: { appId: settings.authConfigId, revision: 0 },
          encryptedVerifier: null,
        },
        db(),
      );
      signal.throwIfAborted();
      callback.searchParams.set('state', state);
      const link = await hosted.link(
        settings,
        composioUserId(scope, settings.entitySecret),
        callback.href,
        signal,
      );
      const expiresAt = await attachMcpHostedAccount(
        context,
        appKey,
        stateHash,
        link.accountId,
        link.expiresAt,
        db(),
      );
      return { authorizationUrl: link.url, expiresAt: expiresAt.toISOString() };
    },

    async complete(
      context: RequestContext,
      input: {
        appKey: McpServiceAppKey;
        state: string;
        origin: string;
        cancelled: boolean;
        code?: string | undefined;
        accountId?: string | undefined;
      },
      signal: AbortSignal,
    ): Promise<'completed' | 'cancelled'> {
      const scope = mcpServiceScope(context);
      const stateHash = mcpOAuthStateHash(input.state);
      const { appKey } = input;
      if (appKey === 'feishu') {
        const binding = await requireFeishuApp(context);
        const attempt = await claimMcpOAuthAttempt(
          context,
          appKey,
          binding,
          stateHash,
          input.origin,
          db(),
        );
        if (input.cancelled) return 'cancelled';
        if (!input.code) throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        const verifier = unseal(
          attempt.encrypted_code_verifier,
          binding.key,
          verifierAAD(scope, stateHash, binding.appId),
          true,
        );
        const callback = new URL(
          mcpOAuthCallbackPath('feishu'),
          attempt.callback_origin,
        ).href;
        signal.throwIfAborted();
        const credentials = await feishu.exchange(
          binding,
          callback,
          input.code,
          verifier,
          signal,
        );
        const label = await feishu.accountLabel(
          credentials.accessToken,
          signal,
        );
        await publishMcpOAuthConnection(
          context,
          appKey,
          binding,
          stateHash,
          {
            label,
            credentials: encryptFeishuCredentials(
              credentials,
              binding.key,
              scope,
              attempt.target_connection_generation,
              binding.appId,
            ),
          },
          db(),
        );
        return 'completed';
      }
      const settings = hostedConfig(appKey);
      const binding = { appId: settings.authConfigId, revision: 0 };
      const attempt = await claimMcpOAuthAttempt(
        context,
        appKey,
        binding,
        stateHash,
        input.origin,
        db(),
      );
      if (input.cancelled) return 'cancelled';
      const accountId = attempt.composio_connected_account_id;
      if (!accountId || input.accountId !== accountId)
        throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
      signal.throwIfAborted();
      const label = await hosted.verify(
        settings,
        appKey,
        composioUserId(scope, settings.entitySecret),
        accountId,
        signal,
      );
      const replaced = await publishMcpOAuthConnection(
        context,
        appKey,
        binding,
        stateHash,
        { label, accountId },
        db(),
      );
      if (replaced && replaced !== accountId) {
        try {
          await hosted.disconnect(settings, replaced, signal);
        } catch {
          console.warn('[mcp-services] replaced account cleanup pending');
        }
      }
      return 'completed';
    },

    async disconnect(
      context: RequestContext,
      appKey: McpServiceAppKey,
      signal: AbortSignal,
    ): Promise<McpServiceDisconnectResponse> {
      const accountId = await revokeMcpConnection(context, appKey, db());
      if (appKey === 'feishu' || !accountId)
        return { status: 'revoked', remoteCleanup: 'not_applicable' };
      try {
        await hosted.disconnect(hostedConfig(appKey), accountId, signal);
        await confirmMcpRemoteRemoval(context, appKey, accountId, db());
        return { status: 'revoked', remoteCleanup: 'completed' };
      } catch {
        return { status: 'revoked', remoteCleanup: 'pending' };
      }
    },

    async refreshFeishu(context: RequestContext, signal: AbortSignal) {
      const binding = await requireFeishuApp(context);
      return refreshFeishuCredentials(context, binding, feishu, signal, db());
    },
  };
}

function configuration() {
  return {
    callbackOrigin: process.env.ALLRICE_MCP_OAUTH_CALLBACK_ORIGIN,
    feishu: {
      appId: process.env.ALLRICE_FEISHU_APP_ID,
      secret: process.env.ALLRICE_FEISHU_APP_SECRET,
      credentialsKey: process.env.ALLRICE_MCP_CREDENTIALS_KEY,
    },
    hosted: {
      apiKey: process.env.ALLRICE_COMPOSIO_API_KEY,
      entitySecret: process.env.ALLRICE_COMPOSIO_ENTITY_SECRET,
      apps: {
        notion: process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_NOTION,
        github: process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB,
        linear: process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_LINEAR,
        gmail: process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_GMAIL,
      },
    },
  };
}

export function isMcpOAuthOrigin(value: string) {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
