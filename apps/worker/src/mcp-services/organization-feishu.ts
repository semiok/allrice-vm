import {
  isBplabsFeishuOrganization,
  unseal,
  type McpOAuthAppBinding,
  type OrganizationFeishuSettings,
} from '@allrice/database/mcp-services';
import {
  mcpServicesCredentialsKey,
  organizationFeishuSecretAAD,
} from './credentials.js';

export type OrganizationFeishuApp = McpOAuthAppBinding & {
  secret: string;
  key: Buffer;
};

export function resolveOrganizationFeishuApp(
  organization: OrganizationFeishuSettings,
  host: {
    appId?: string | undefined;
    secret?: string | undefined;
    credentialsKey?: string | undefined;
  },
): OrganizationFeishuApp | null {
  const { app, organizationId, slug } = organization;
  try {
    if (app) {
      const appId = app.app_id?.trim();
      if (!app.enabled || !appId || !app.encrypted_app_secret) return null;
      const key = mcpServicesCredentialsKey(host.credentialsKey);
      const secret = unseal(
        app.encrypted_app_secret,
        key,
        organizationFeishuSecretAAD(organizationId, appId, app.revision),
        true,
      ).trim();
      return secret ? { appId, revision: app.revision, secret, key } : null;
    }
    if (!isBplabsFeishuOrganization(organizationId, slug)) return null;
    const appId = host.appId?.trim();
    const secret = host.secret?.trim();
    if (!appId || !secret) return null;
    return {
      appId,
      secret,
      revision: 0,
      key: mcpServicesCredentialsKey(host.credentialsKey),
    };
  } catch {
    // A disabled or unreadable company row always vetoes the host fallback.
    if (app?.enabled)
      console.warn('[mcp-services] company Feishu credentials unavailable', {
        organizationId,
        revision: app.revision,
      });
    return null;
  }
}
