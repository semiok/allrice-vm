import { MCP_APPS, runtimeFeatureEnabled } from '@allrice/contracts';
import {
  deploymentProfile,
  installationAllows,
} from '@allrice/contracts/deployment';

export function mcpDeploymentEnabled() {
  return (
    (deploymentProfile() === 'dev' &&
      process.env.ALLRICE_CLOUD_MCP_ENABLED === undefined) ||
    runtimeFeatureEnabled('ALLRICE_CLOUD_MCP_ENABLED')
  );
}

export function mcpDeploymentConfigured() {
  return (
    mcpDeploymentEnabled() &&
    (deploymentProfile() === 'dev' ||
      /^[a-f0-9]{64}$/i.test(process.env.ALLRICE_MCP_CREDENTIAL_KEY ?? ''))
  );
}

export function disabledMcpAppEndpoints(): string[] {
  return (['github', 'linear'] as const)
    .filter((app) => !installationAllows(app))
    .map((app) => MCP_APPS[app].endpoint);
}

export function mcpDeploymentAllows(endpoint: string) {
  return (
    mcpDeploymentConfigured() && !disabledMcpAppEndpoints().includes(endpoint)
  );
}
