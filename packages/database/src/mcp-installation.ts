import type postgres from 'postgres';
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

// Keep one authority grammar for PostgreSQL and the Worker. A stored URL
// with an ambiguous authority cannot bypass a partial installation policy.
// New connections store the WHATWG serialization used by the transport.
const httpsAuthority = String.raw`^[Hh][Tt][Tt][Pp][Ss]:/*([A-Za-z0-9._-]+|\[[A-Fa-f0-9:.]+\])(?::(?:0*443)?)?(?:/|$)`;
const httpsAuthorityPattern = new RegExp(httpsAuthority);

function disabledMcpAppHosts() {
  return (['github', 'linear'] as const)
    .filter((app) => !installationAllows(app))
    .map((app) => new URL(MCP_APPS[app].endpoint).hostname);
}

export function mcpDeploymentAllows(endpoint: string) {
  if (!mcpDeploymentConfigured()) return false;
  const disabled = disabledMcpAppHosts();
  if (!disabled.length) return true;
  const authority = endpoint
    .replace(/[\t\r\n]/g, '')
    .replaceAll('\\', '/')
    .replace(/^ +| +$/g, '')
    .match(httpsAuthorityPattern)?.[1];
  return (
    authority !== undefined &&
    !disabled.includes(authority.toLowerCase().replace(/\.+$/, ''))
  );
}

export function installedMcpEndpoint(
  sql: postgres.Sql | postgres.TransactionSql,
  endpoint: postgres.Fragment,
) {
  if (!mcpDeploymentConfigured()) return sql`false`;
  const disabled = disabledMcpAppHosts();
  if (!disabled.length) return sql`true`;
  return sql`coalesce(
    rtrim(lower(substring(
      btrim(replace(translate(${endpoint}, ${'\t\r\n'}, ''), ${'\\'}, '/')) collate "C"
      from ${httpsAuthority}
    )), '.') <> all(${disabled}::text[]),
    false
  )`;
}
