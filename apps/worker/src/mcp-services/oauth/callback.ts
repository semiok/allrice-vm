import { feishuToolGrants } from '../providers/feishu-scopes.js';
import { pinnedMcpProviderFetch } from '../providers/execute.js';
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
  failMcpOAuthAttempt,
  isConfirmedMcpPublicationRollback,
  mcpDatabase,
  mcpOAuthCallbackPath,
  mcpOAuthProvider,
  mcpOAuthStateHash,
  McpServiceError,
  mcpServiceScope,
  monotonicPortalDeadline,
  publishMcpOAuthConnection,
  readMcpHostedCleanup,
  retireUnattachedMcpHostedAccount,
  readOrganizationFeishuSettings,
  readMcpOAuthPublication,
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

const oauthSettlementTimeoutMs = 25_000;

export function createMcpServicesOAuth(
  options: {
    sql?: ReturnType<typeof mcpDatabase>;
    lifetime?: AbortSignal;
    fetchProvider?: typeof fetch;
    configuration?: ReturnType<typeof mcpServicesConfiguration>;
  } = {},
) {
  const fetchProvider = options.fetchProvider ?? pinnedMcpProviderFetch;
  const config = options.configuration ?? mcpServicesConfiguration();
  const lifetime = options.lifetime ?? new AbortController().signal;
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

  async function cleanupHostedAccounts(
    context: RequestContext,
    appKey: McpServiceAppKey,
    pending: string[],
    signal: AbortSignal,
    portalPublishBefore = Infinity,
  ): Promise<McpServiceDisconnectResponse['remoteCleanup']> {
    if (appKey === 'feishu' || !pending.length) return 'not_applicable';
    const removed: string[] = [];
    try {
      const settings = hostedConfig(appKey);
      const userId = composioUserId(
        mcpServiceScope(context),
        settings.entitySecret,
      );
      const client =
        portalPublishBefore === Infinity
          ? hosted
          : createComposioOAuth(async (url, init) => {
              signal.throwIfAborted();
              const remaining = Math.floor(
                portalPublishBefore - performance.now(),
              );
              if (remaining <= 0)
                throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
              const requestSignal =
                remaining < oauthSettlementTimeoutMs
                  ? AbortSignal.any([signal, AbortSignal.timeout(remaining)])
                  : signal;
              return fetchProvider(url, { ...init, signal: requestSignal });
            });
      for (const accountId of pending) {
        if (signal.aborted || performance.now() >= portalPublishBefore) break;
        try {
          await client.disconnect(settings, appKey, userId, accountId, signal);
          removed.push(accountId);
        } catch {
          // The exact ID remains in the durable cleanup list.
        }
      }
      await confirmMcpRemoteRemoval(context, appKey, removed, db());
      if (removed.length === pending.length) return 'completed';
    } catch {
      // Local revocation and the cleanup list are already committed.
    }
    console.warn('[mcp-services] hosted account cleanup pending');
    return 'pending';
  }

  // Cleanup uses the service-owned account ID ledger and verifies its owner.
  // An admitted revocation or failed attempt still needs cleanup after logout.
  async function reconcileHostedAccounts(
    context: RequestContext,
    appKey: McpServiceAppKey,
    signal: AbortSignal,
    portalPublishBefore = Infinity,
  ) {
    if (appKey === 'feishu' || performance.now() >= portalPublishBefore) return;
    try {
      const pending = await readMcpHostedCleanup(db(), {
        ...mcpServiceScope(context),
        appKey,
      });
      await cleanupHostedAccounts(
        context,
        appKey,
        pending,
        signal,
        portalPublishBefore,
      );
    } catch {
      console.warn('[mcp-services] hosted account cleanup pending');
    }
  }

  async function retireHostedAttempt(
    context: RequestContext,
    appKey: McpServiceAppKey,
    accountId: string | null | undefined,
    signal: AbortSignal,
  ) {
    try {
      if (accountId)
        await retireUnattachedMcpHostedAccount(
          context,
          appKey,
          accountId,
          db(),
        );
      await reconcileHostedAccounts(context, appKey, signal);
    } catch {
      console.warn('[mcp-services] hosted account cleanup pending');
    }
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
    ): Promise<McpServiceConnectResponse & { attemptStateHash: string }> {
      const scope = mcpServiceScope(context);
      const state = randomBytes(32).toString('base64url');
      const stateHash = mcpOAuthStateHash(state);
      if (!isMcpOAuthOrigin(redirectOrigin))
        throw new McpServiceError('MCP_INVALID_REQUEST');
      const app = appKey === 'feishu' ? await requireFeishuApp(context) : null;
      const configured = config.callbackOrigin?.trim();
      // Only the approved, host-bound Feishu app may use a separate public
      // callback origin. Tenant apps, hosted OAuth and local HTTP use their
      // own login origin.
      const callbackOrigin =
        app?.revision === 0 && redirectOrigin.startsWith('https:') && configured
          ? configured
          : redirectOrigin;
      if (
        !isMcpOAuthOrigin(callbackOrigin) ||
        (callbackOrigin !== redirectOrigin &&
          !callbackOrigin.startsWith('https:'))
      )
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

      if (app) {
        const binding = app;
        const verifier = randomBytes(32).toString('base64url');
        const { attempt } = await beginMcpOAuthAttempt(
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
          attemptStateHash: stateHash,
        };
      }

      if (appKey === 'feishu')
        throw new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED');
      const settings = hostedConfig(appKey);
      const { pending } = await beginMcpOAuthAttempt(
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
      let expiresAt;
      try {
        expiresAt = await attachMcpHostedAccount(
          context,
          appKey,
          stateHash,
          link.accountId,
          link.expiresAt,
          db(),
        );
      } catch (error) {
        await retireHostedAttempt(context, appKey, link.accountId, signal);
        throw error;
      }
      await cleanupHostedAccounts(
        context,
        appKey,
        pending,
        AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      );
      return {
        authorizationUrl: link.url,
        expiresAt: expiresAt.toISOString(),
        attemptStateHash: stateHash,
      };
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
        portalExpiresAt?: number | undefined;
      },
      signal: AbortSignal,
    ): Promise<'completed' | 'cancelled' | 'pending' | 'failed'> {
      const scope = mcpServiceScope(context);
      const stateHash = mcpOAuthStateHash(input.state);
      const { appKey, portalExpiresAt } = input;
      const portalPublishBefore =
        monotonicPortalDeadline(portalExpiresAt).publishBefore;
      if (performance.now() >= portalPublishBefore)
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
      const app = appKey === 'feishu' ? await requireFeishuApp(context) : null;
      const settings = appKey === 'feishu' ? null : hostedConfig(appKey);
      const binding = app ?? { appId: settings!.authConfigId, revision: 0 };
      if (!input.cancelled && !(app ? input.code : input.accountId))
        throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');

      signal.throwIfAborted();
      const claim = await claimMcpOAuthAttempt(
        context,
        {
          appKey,
          binding,
          stateHash,
          origin: input.origin,
          cancelled: input.cancelled,
          accountId: input.accountId,
          portalPublishBefore,
        },
        db(),
      );
      const settlementSignal = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(oauthSettlementTimeoutMs),
      ]);
      if (!claim.attempt) {
        // A cancellation committed by this invocation owns service settlement.
        const cleanupDeadline = claim.acceptedCancellation
          ? Infinity
          : portalPublishBefore;
        if (performance.now() >= cleanupDeadline)
          throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
        if (claim.result !== 'pending')
          await reconcileHostedAccounts(
            context,
            appKey,
            settlementSignal,
            cleanupDeadline,
          );
        return claim.result;
      }
      const { attempt, dispatchBefore } = claim;
      let exchangeDispatched = false;
      let exchangeConfirmed = false;
      // Fetch checks the same window for every request, including Composio's
      // profile lookup, and cancels a queued connection at the deadline.
      const fetchDuringClaim: typeof fetch = async (url, init) => {
        const remaining = Math.floor(dispatchBefore - performance.now());
        if (remaining <= 0)
          throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
        const exchanging = app !== null && init?.method === 'POST';
        if (exchanging) exchangeDispatched = true;
        try {
          return await fetchProvider(url, {
            ...init,
            signal: AbortSignal.any([
              init?.signal ?? settlementSignal,
              AbortSignal.timeout(remaining),
            ]),
          });
        } catch (error) {
          const cause = error instanceof Error ? (error.cause ?? error) : error;
          // The fixed token endpoint never follows redirects. A local DNS
          // error occurs before its request could be written to a connection.
          if (
            exchanging &&
            cause instanceof Error &&
            'code' in cause &&
            (cause.code === 'ENOTFOUND' || cause.code === 'EAI_AGAIN')
          )
            exchangeDispatched = false;
          throw error;
        }
      };
      const rememberFailure = async () => {
        await failMcpOAuthAttempt(
          context,
          appKey,
          stateHash,
          attempt.claim_id!,
          db(),
        ).catch(() => {
          console.warn(
            '[mcp-services] OAuth failure receipt remains unsettled',
          );
        });
        await reconcileHostedAccounts(context, appKey, settlementSignal);
      };

      const verified = await (async () => {
        if (app) {
          const exchange = createFeishuOAuth(fetchDuringClaim);
          const verifier = unseal(
            attempt.encrypted_code_verifier,
            app.key,
            verifierAAD(scope, stateHash, app.appId),
            true,
          );
          const callback = new URL(
            mcpOAuthCallbackPath('feishu'),
            attempt.callback_origin,
          ).href;
          const credentials = await exchange.exchange(
            app,
            callback,
            input.code!,
            verifier,
            settlementSignal,
          );
          exchangeConfirmed = true;
          const label = await exchange.accountLabel(
            credentials.accessToken,
            settlementSignal,
          );
          return {
            label,
            feishuToolGrants: feishuToolGrants(credentials.scope),
            sealCredentials: (credentialRevision: number) =>
              encryptFeishuCredentials(credentials, app.key, scope, {
                generation: attempt.target_connection_generation,
                credentialRevision,
                binding: app,
              }),
          };
        }
        const accountId = attempt.composio_connected_account_id;
        if (
          appKey === 'feishu' ||
          !settings ||
          !accountId ||
          input.accountId !== accountId
        )
          throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
        const label = await createComposioOAuth(fetchDuringClaim).verify(
          settings,
          appKey,
          composioUserId(scope, settings.entitySecret),
          accountId,
          settlementSignal,
        );
        return { label, accountId };
      })().catch(async (error: unknown) => {
        // A lost token response cannot establish whether Feishu consumed the
        // code. Keep this claim pending, even after the dispatch window ends.
        const rejected =
          error instanceof McpServiceError &&
          error.code === 'MCP_OAUTH_ATTEMPT_INVALID';
        if (exchangeDispatched && !exchangeConfirmed && !rejected) return null;
        const expiredDuringFetch =
          Math.floor(dispatchBefore - performance.now()) <= 0 &&
          error instanceof McpServiceError &&
          error.code === 'MCP_PROVIDER_UNAVAILABLE';
        await rememberFailure();
        if (expiredDuringFetch)
          throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
        throw error;
      });
      if (!verified) return 'pending';

      let pending;
      try {
        pending = await publishMcpOAuthConnection(
          context,
          appKey,
          binding,
          stateHash,
          attempt.claim_id!,
          verified,
          db(),
          portalPublishBefore,
        );
      } catch (error) {
        if (isConfirmedMcpPublicationRollback(error)) {
          await rememberFailure();
          throw error;
        }
        const receipt = await readMcpOAuthPublication(
          context,
          appKey,
          stateHash,
          input.origin,
          db(),
        );
        if (receipt === 'completed') {
          await reconcileHostedAccounts(context, appKey, settlementSignal);
          return receipt;
        }
        throw error;
      }
      await cleanupHostedAccounts(context, appKey, pending, settlementSignal);
      return 'completed';
    },

    async disconnect(
      context: RequestContext,
      appKey: McpServiceAppKey,
      expectedGeneration: number,
      signal: AbortSignal,
    ): Promise<McpServiceDisconnectResponse> {
      const { generation, pending } = await revokeMcpConnection(
        context,
        appKey,
        expectedGeneration,
        db(),
      );
      return {
        status: 'revoked',
        connectionGeneration: generation,
        remoteCleanup: await cleanupHostedAccounts(
          context,
          appKey,
          pending,
          signal,
        ),
      };
    },

    async refreshFeishu(context: RequestContext, signal: AbortSignal) {
      const binding = await requireFeishuApp(context);
      return refreshFeishuCredentials(
        context,
        binding,
        feishu,
        signal,
        lifetime,
        db(),
      );
    },
  };
}

export function mcpServicesConfiguration() {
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
