import { createHash } from 'node:crypto';
import { z } from 'zod';
import { McpServiceError } from '@allrice/database/mcp-services';
import type { FeishuCredentials } from '../credentials.js';
import type { OrganizationFeishuApp } from '../organization-feishu.js';
import { feishuRuntimeScopes } from '../providers/feishu-scopes.js';
import { jsonBody, providerJson, providerResponse } from './provider-http.js';

const tokenEndpoint = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const identityEndpoint = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
const seconds = z.int().positive().max(2_147_483_647);
const tokenResponse = z.object({
  code: z.literal(0),
  access_token: z.string().min(1),
  expires_in: seconds,
  refresh_token: z.string().min(1),
  refresh_token_expires_in: seconds,
  scope: z.string(),
});
const tokenResult = z.union([
  tokenResponse,
  z.object({ code: z.literal([20003, 20004]) }),
]);
const identityResponse = z.object({
  code: z.literal(0),
  data: z.object({
    name: z.string().trim().min(1),
    tenant_name: z.string().trim().optional(),
  }),
});

export function feishuAuthorizationUrl(
  app: OrganizationFeishuApp,
  callback: string,
  state: string,
  verifier: string,
) {
  const url = new URL(
    'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
  );
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: app.appId,
    redirect_uri: callback,
    state,
    scope: feishuRuntimeScopes.join(' '),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

export function createFeishuOAuth(fetchProvider: typeof fetch) {
  async function token(
    app: OrganizationFeishuApp,
    grant: { grant_type: 'authorization_code' | 'refresh_token' } & Record<
      string,
      string
    >,
    signal: AbortSignal,
  ): Promise<FeishuCredentials> {
    const sentAt = Date.now();
    const body = jsonBody({
      client_id: app.appId,
      client_secret: app.secret,
      ...grant,
    });
    const response = await providerResponse(
      fetchProvider,
      tokenEndpoint,
      signal,
      {
        method: 'POST',
        headers: { 'content-type': body['content-type'] },
        body: body.body,
      },
    );
    const exchanging = grant.grant_type === 'authorization_code';
    if (exchanging && [400, 401, 403].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
    }
    const issued = await providerJson(response, tokenResult);
    if (issued.code !== 0)
      throw new McpServiceError(
        exchanging ? 'MCP_OAUTH_ATTEMPT_INVALID' : 'MCP_PROVIDER_UNAVAILABLE',
      );
    return {
      accessToken: issued.access_token,
      refreshToken: issued.refresh_token,
      accessExpiresAt: sentAt + issued.expires_in * 1000,
      refreshExpiresAt: sentAt + issued.refresh_token_expires_in * 1000,
      scope: issued.scope,
    };
  }
  return {
    exchange(
      app: OrganizationFeishuApp,
      callback: string,
      code: string,
      verifier: string,
      signal: AbortSignal,
    ) {
      return token(
        app,
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: callback,
          code_verifier: verifier,
        },
        signal,
      );
    },
    refresh(
      app: OrganizationFeishuApp,
      refreshToken: string,
      signal: AbortSignal,
    ) {
      return token(
        app,
        { grant_type: 'refresh_token', refresh_token: refreshToken },
        signal,
      );
    },
    async accountLabel(accessToken: string, signal: AbortSignal) {
      const response = await providerResponse(
        fetchProvider,
        identityEndpoint,
        signal,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}` },
        },
      );
      const { data } = await providerJson(response, identityResponse);
      return [data.name, data.tenant_name]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 256);
    },
  };
}
