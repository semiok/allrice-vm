import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import {
  McpServiceError,
  type McpServiceScope,
} from '@allrice/database/mcp-services';
import { jsonBody, providerJson, providerResponse } from './provider-http.js';

const backend = 'https://backend.composio.dev/api/v3';
export type HostedApp = Exclude<McpServiceAppKey, 'feishu'>;
export type HostedOAuthConfig = {
  apiKey: string;
  entitySecret: string;
  authConfigId: string;
};
export const hostedAccountId = z
  .string()
  .max(128)
  .regex(/^ca_[A-Za-z0-9_-]+$/);

const accountLink = z.object({
  connected_account_id: hostedAccountId,
  redirect_url: z.url(),
  expires_at: z.iso.datetime({ offset: true }),
});
const accountOwner = z.object({
  id: hostedAccountId,
  user_id: z.string(),
  toolkit: z.object({ slug: z.string() }),
});
const accountDetails = accountOwner.extend({
  auth_config: z.object({ id: z.string(), is_disabled: z.boolean() }),
  status: z.string(),
  is_disabled: z.boolean(),
  state: z
    .object({
      val: z.object({ displayName: z.string().trim().nullish() }).nullish(),
    })
    .nullish(),
});
const profileResponse = z.object({ status: z.literal(200), data: z.unknown() });

export function composioUserId(scope: McpServiceScope, entitySecret: string) {
  const input = `${scope.organizationId}:${scope.workspaceId}:${scope.personId}`;
  return 'ar_' + createHmac('sha256', entitySecret).update(input).digest('hex');
}

const profileLabel = z
  .string()
  .trim()
  .min(1)
  .transform((value) => value.slice(0, 256));

// Only four fixed current-user requests, used during OAuth for providers that
// omit the display name. The account, URL and GraphQL query are never model input.
const profiles = {
  github: {
    endpoint: 'https://api.github.com/user',
    method: 'GET',
    label: z.object({ login: profileLabel }).transform(({ login }) => login),
  },
  gmail: {
    endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    method: 'GET',
    label: z
      .object({ emailAddress: profileLabel })
      .transform(({ emailAddress }) => emailAddress),
  },
  notion: {
    endpoint: 'https://api.notion.com/v1/users/me',
    method: 'GET',
    parameters: [
      { name: 'Notion-Version', value: '2022-06-28', type: 'header' },
    ],
    label: z
      .object({ bot: z.object({ workspace_name: profileLabel }) })
      .transform(({ bot }) => bot.workspace_name),
  },
  linear: {
    endpoint: 'https://api.linear.app/graphql',
    method: 'POST',
    body: { query: 'query { organization { name } }' },
    label: z
      .object({
        data: z.object({ organization: z.object({ name: profileLabel }) }),
      })
      .transform(({ data }) => data.organization.name),
  },
} satisfies Record<
  HostedApp,
  {
    endpoint: string;
    method: string;
    label: z.ZodType<string>;
    body?: object;
    parameters?: object[];
  }
>;

export function createComposioOAuth(fetchProvider: typeof fetch) {
  function request(
    path: string,
    config: HostedOAuthConfig,
    signal: AbortSignal,
    method: string,
    body?: object,
  ) {
    const json = body && jsonBody(body);
    return providerResponse(fetchProvider, backend + path, signal, {
      method,
      headers: {
        'x-api-key': config.apiKey,
        ...(json && { 'content-type': json['content-type'] }),
      },
      ...(json && { body: json.body }),
    });
  }

  return {
    async link(
      config: HostedOAuthConfig,
      userId: string,
      callback: string,
      signal: AbortSignal,
    ) {
      const response = await request(
        '/connected_accounts/link',
        config,
        signal,
        'POST',
        {
          auth_config_id: config.authConfigId,
          user_id: userId,
          callback_url: callback,
        },
      );
      const link = await providerJson(response, accountLink);
      const url = new URL(link.redirect_url);
      if (url.protocol !== 'https:' || url.username || url.password)
        throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
      return {
        accountId: link.connected_account_id,
        url: url.href,
        expiresAt: new Date(link.expires_at),
      };
    },
    async verify(
      config: HostedOAuthConfig,
      app: HostedApp,
      userId: string,
      accountId: string,
      signal: AbortSignal,
    ) {
      const response = await request(
        '/connected_accounts/' + encodeURIComponent(accountId),
        config,
        signal,
        'GET',
      );
      const account = await providerJson(response, accountDetails);
      if (
        account.id !== accountId ||
        account.user_id !== userId ||
        account.toolkit.slug !== app ||
        account.auth_config.id !== config.authConfigId ||
        account.auth_config.is_disabled ||
        account.status !== 'ACTIVE' ||
        account.is_disabled
      )
        throw new McpServiceError('MCP_OAUTH_ATTEMPT_INVALID');
      if (account.state?.val?.displayName)
        return account.state.val.displayName.slice(0, 256);

      const { label, ...profile } = profiles[app];
      const profileReply = await request(
        '/tools/execute/proxy',
        config,
        signal,
        'POST',
        {
          ...profile,
          user_id: userId,
          connected_account_id: accountId,
        },
      );
      const { data } = await providerJson(profileReply, profileResponse);
      const parsed = label.safeParse(data);
      if (!parsed.success)
        throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
      return parsed.data;
    },
    async disconnect(
      config: HostedOAuthConfig,
      app: HostedApp,
      userId: string,
      accountId: string,
      signal: AbortSignal,
    ) {
      const path = '/connected_accounts/' + encodeURIComponent(accountId);
      // Pending IDs can come from superseded links that were never published.
      // Verify their owner before deleting anything on the provider.
      const details = await request(path, config, signal, 'GET');
      if (details.status === 404) {
        await details.body?.cancel().catch(() => {});
        return;
      }
      const owner = await providerJson(details, accountOwner);
      if (
        owner.id !== accountId ||
        owner.user_id !== userId ||
        owner.toolkit.slug !== app
      )
        throw new McpServiceError('MCP_PROVIDER_UNAVAILABLE');
      const response = await request(path, config, signal, 'DELETE');
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      await providerJson(response, z.object({ success: z.literal(true) }));
    },
  };
}
