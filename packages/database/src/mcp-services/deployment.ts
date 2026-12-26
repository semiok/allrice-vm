import {
  deploymentProfile,
  installationAllows,
} from '@allrice/contracts/deployment';
import {
  McpServiceAppKeySchema,
  type McpServiceAppKey,
} from '@allrice/contracts/mcp-services';
import { encryptionKey } from '../mcp-credentials.ts';
import { mcpDeploymentEnabled } from '../mcp-installation.ts';

export function feishuMcpDeploymentEnabled() {
  return mcpDeploymentEnabled() && installationAllows('feishu');
}

export function mcpServicesDeploymentConfiguration() {
  const feishu = feishuMcpDeploymentEnabled();
  const composio = mcpDeploymentEnabled() && installationAllows('composio');
  const candidateKey = feishu
    ? process.env.ALLRICE_MCP_CREDENTIALS_KEY
    : undefined;
  let credentialsKey: string | undefined;
  if (candidateKey) {
    try {
      encryptionKey(candidateKey);
      credentialsKey = candidateKey;
    } catch {
      // An unreadable key cannot enable a managed Feishu connection.
    }
  }

  return {
    callbackOrigin: process.env.ALLRICE_MCP_OAUTH_CALLBACK_ORIGIN,
    feishu: {
      appId: feishu
        ? process.env.ALLRICE_FEISHU_APP_ID?.trim() || undefined
        : undefined,
      secret: feishu
        ? process.env.ALLRICE_FEISHU_APP_SECRET?.trim() || undefined
        : undefined,
      credentialsKey,
    },
    hosted: {
      apiKey: composio
        ? process.env.ALLRICE_COMPOSIO_API_KEY?.trim()
        : undefined,
      entitySecret: composio
        ? process.env.ALLRICE_COMPOSIO_ENTITY_SECRET?.trim()
        : undefined,
      apps: {
        notion: composio
          ? process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_NOTION?.trim()
          : undefined,
        github:
          composio && installationAllows('github')
            ? process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB?.trim()
            : undefined,
        linear:
          composio && installationAllows('linear')
            ? process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_LINEAR?.trim()
            : undefined,
        gmail: composio
          ? process.env.ALLRICE_COMPOSIO_AUTH_CONFIG_GMAIL?.trim()
          : undefined,
      },
    },
  };
}

export function configuredMcpServiceApps(): ReadonlySet<McpServiceAppKey> {
  const apps = McpServiceAppKeySchema.options;
  if (deploymentProfile() === 'dev')
    return new Set(mcpDeploymentEnabled() ? apps : []);
  const { feishu, hosted } = mcpServicesDeploymentConfiguration();
  return new Set(
    apps.filter((app) =>
      app === 'feishu'
        ? Boolean(feishu.credentialsKey)
        : Boolean(hosted.apiKey && hosted.entitySecret && hosted.apps[app]),
    ),
  );
}
