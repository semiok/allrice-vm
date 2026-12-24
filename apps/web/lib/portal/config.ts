import { safeNavigationQuery } from './navigation-query';
import {
  builtInAdminHosts,
  builtInEmployeeHosts,
  canonicalHost,
  deploymentPortal,
  productionPortalOrigin,
  legacyEmployeeHosts,
  loopbackHosts,
  portalEntries,
  type PortalEntry,
} from '../../server/portal-hosts.mjs';
export type PortalKind = 'platform_admin' | 'tenant';

export interface PortalDefinition {
  key: 'runtime-console' | 'snow' | 'drink';
  kind: PortalKind;
  title: string;
  subtitle: string;
  hosts: readonly string[];
  username: string;
  passwordEnvironmentVariable: string;
  homePath: string;
  principal: {
    organizationSlug: string;
    organizationName: string;
    workspaceSlug: string;
    workspaceName: string;
    email: string;
    displayName: string;
    role: 'admin' | 'member';
  };
}

const definitions: readonly PortalDefinition[] = [
  {
    key: 'runtime-console',
    kind: 'platform_admin',
    title: 'Allrice 管理后台',
    subtitle: '使用管理员账号登录，管理公司、员工与平台配置。',
    hosts: builtInAdminHosts,
    username: process.env.ALLRICE_PLATFORM_ADMIN_USER ?? 'admin',
    passwordEnvironmentVariable: 'ALLRICE_PLATFORM_ADMIN_PASSWORD',
    homePath: '/runtime-console',
    principal: {
      organizationSlug: 'allrice-platform',
      organizationName: 'AllRice Platform',
      workspaceSlug: 'control-plane',
      workspaceName: 'Platform Control Plane',
      email:
        process.env.ALLRICE_PLATFORM_BOOTSTRAP_EMAIL ?? 'semiokshen@gmail.com',
      displayName: 'AllRice Platform Administrator',
      role: 'member',
    },
  },
  {
    key: 'snow',
    kind: 'tenant',
    title: 'Snow · AllRice',
    subtitle: '与分配给 Snow 的 AI 员工一起工作。',
    hosts: legacyEmployeeHosts.snow,
    username: process.env.ALLRICE_SNOW_USER ?? 'snow',
    passwordEnvironmentVariable: 'ALLRICE_SNOW_PASSWORD',
    homePath: '/',
    principal: {
      organizationSlug: 'snow',
      organizationName: 'Snow',
      workspaceSlug: 'default',
      workspaceName: '默认工作区',
      email:
        process.env.ALLRICE_SNOW_BOOTSTRAP_EMAIL ??
        'snow@bootstrap.allrice.local',
      displayName: 'Snow',
      role: 'member',
    },
  },
  {
    key: 'drink',
    kind: 'tenant',
    title: 'Drink · AllRice',
    subtitle: '与分配给 Drink 的 AI 员工一起工作。',
    hosts: legacyEmployeeHosts.drink,
    username: process.env.ALLRICE_DRINK_USER ?? 'drink',
    passwordEnvironmentVariable: 'ALLRICE_DRINK_PASSWORD',
    homePath: '/',
    principal: {
      organizationSlug: 'drink',
      organizationName: 'Drink',
      workspaceSlug: 'default',
      workspaceName: '默认工作区',
      email:
        process.env.ALLRICE_DRINK_BOOTSTRAP_EMAIL ??
        'drink@bootstrap.allrice.local',
      displayName: 'Drink',
      role: 'member',
    },
  },
] as const;

export function portalAuthEnabled() {
  return (
    deploymentPortal() !== null ||
    process.env.ALLRICE_PORTAL_AUTH_ENABLED === '1'
  );
}

/** A request's Host as the portal has always compared it: lowercase, without port
 * or brackets. Built-in and loopback hosts are compared in exactly this form, as
 * before; every exported check reads the raw Host through it once. */
export function normalizeHost(value: string | null | undefined) {
  if (!value) return '';
  const first = value.split(',')[0]?.trim().toLowerCase() ?? '';
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end >= 0 ? first.slice(1, end) : first;
  }
  return first.split(':')[0] ?? '';
}

/** Whether a normalized host is one of these configured entries. Entries are
 * canonical, so an IPv6 host is compressed first and its equivalent spellings
 * match; loopback hosts are never entries. */
const listed = (entries: readonly PortalEntry[], host: string) => {
  const form = host.includes(':') ? canonicalHost(`[${host}]`) : host;
  return entries.some((entry) => entry.host === form);
};

export const employeePortalAuthority = () => {
  const portal = deploymentPortal();
  return portal
    ? new URL(portal.employeeOrigin).host
    : (portalEntries().employee[0]?.authority ?? builtInEmployeeHosts[0]!);
};

export const adminPortalAuthority = () => {
  const portal = deploymentPortal();
  return portal
    ? new URL(portal.adminOrigin).host
    : (portalEntries().admin[0]?.authority ?? builtInAdminHosts[0]!);
};

export function isSinglePortalHost(host: string | null | undefined) {
  return (
    deploymentPortal()?.mode === 'single' && !!productionPortalOrigin(host)
  );
}

export function isAdminConsolePath(path: string) {
  return /^\/runtime-console(\/|$)/.test(path);
}

export function isPlatformAdminPortalPath(path: string) {
  return (
    isAdminConsolePath(path) ||
    (/^\/api\/v1\/admin(\/|$)/.test(path) &&
      path !== '/api/v1/admin/local-mcp' &&
      path !== '/api/v1/admin/local-browser')
  );
}

// These take a normalized host; the exported checks below normalize once.
const isEmployeeHost = (host: string) =>
  builtInEmployeeHosts.includes(host) || listed(portalEntries().employee, host);
const isUnifiedHost = (host: string) =>
  isEmployeeHost(host) ||
  (loopbackHosts.includes(host) &&
    (process.env.ALLRICE_LOCAL_PORTAL ?? 'unified') === 'unified');

/** The shared employee entry: allrice.bplabs.xyz, plus the hosts a deployment lists
 * in ALLRICE_EMPLOYEE_PORTAL_HOSTS (its own domain; comma separated). */
export function isEmployeePortalHost(host: string | null | undefined) {
  const portal = deploymentPortal();
  if (portal)
    return (
      portal.mode === 'split' &&
      productionPortalOrigin(host) === portal.employeeOrigin
    );
  return isEmployeeHost(normalizeHost(host));
}

/** The shared entry never selects a person or organization from its hostname. */
export function isUnifiedPortalHost(host: string | null | undefined) {
  if (deploymentPortal()) return productionPortalOrigin(host) !== null;
  return isUnifiedHost(normalizeHost(host));
}

export function resolvePortal(
  host: string | null | undefined,
  adminView = false,
) {
  const portal = deploymentPortal();
  if (!portal) return portalForHost(normalizeHost(host));
  if (
    productionPortalOrigin(host) !== portal.adminOrigin ||
    (portal.mode === 'single' && !adminView)
  )
    return null;
  return {
    ...definitions[0]!,
    hosts: [],
    username: '',
  };
}

function portalForHost(normalized: string) {
  if (isUnifiedHost(normalized)) return null;
  if (loopbackHosts.includes(normalized)) {
    const localKey = process.env.ALLRICE_LOCAL_PORTAL ?? 'snow';
    return (
      definitions.find((definition) => definition.key === localKey) ?? null
    );
  }
  // The admin portal also takes ALLRICE_ADMIN_PORTAL_HOSTS.
  return (
    definitions.find(
      (definition) =>
        definition.hosts.includes(normalized) ||
        (definition.kind === 'platform_admin' &&
          listed(portalEntries().admin, normalized)),
    ) ?? null
  );
}

/** Public employee and admin entries accept only their own account kind.
 * Unconfigured localhost keeps the development harness usable with either role.
 */
export function portalAccountKind(
  host: string | null | undefined,
  adminView = false,
) {
  if (deploymentPortal()) {
    if (!productionPortalOrigin(host)) return undefined;
    return resolvePortal(host, adminView) ? 'platform_admin' : 'employee';
  }
  const value = normalizeHost(host);
  if (isEmployeeHost(value)) return 'employee' as const;
  const portal = portalForHost(value);
  return portal?.kind === 'platform_admin'
    ? ('platform_admin' as const)
    : portal?.kind === 'tenant'
      ? ('employee' as const)
      : undefined;
}

export function portalPublicView(portal: PortalDefinition) {
  return {
    key: portal.key,
    kind: portal.kind,
    title: portal.title,
    subtitle: portal.subtitle,
    username: portal.username,
    homePath: portal.homePath,
  };
}

/** All companies share the same account portal; the login selects membership. A
 * deployment with its own employee domain links there instead of allrice.bplabs.xyz. */
export function tenantTrialPortal(_organizationSlug: string, origin: string) {
  const portal = deploymentPortal();
  if (portal) return portal.employeeOrigin + '/';
  const source = new URL(origin);
  if (['localhost', '127.0.0.1', '[::1]'].includes(source.hostname))
    return `${source.origin}/`;
  return `https://${employeePortalAuthority()}/`;
}

/** Deployment bootstrap only. Never expose these values through publicPortal. */
export function legacyPortalMigrationAccounts() {
  if (deploymentPortal()) return [];
  return definitions.map((portal) => ({
    email: portal.principal.email,
    username: portal.username,
    organizationSlug: portal.principal.organizationSlug,
    workspaceSlug: portal.principal.workspaceSlug,
    kind:
      portal.kind === 'tenant'
        ? ('employee' as const)
        : ('platform_admin' as const),
    ...(portal.kind === 'platform_admin'
      ? { initialPassword: process.env[portal.passwordEnvironmentVariable] }
      : {}),
  }));
}

/** Navigation only; device credentials, callbacks and downloads keep their host. */
export function legacyPortalNavigation(request: {
  url: string;
  method: string;
  headers: Headers;
}) {
  if (deploymentPortal() || !['GET', 'HEAD'].includes(request.method))
    return null;
  const host = normalizeHost(request.headers.get('host')),
    portal = portalForHost(host);
  if (!portal || !portal.hosts.includes(host)) return null;
  // The admin entry itself, and an alias this deployment lists as one of its own
  // entries, are served here rather than moved.
  if (
    host === builtInAdminHosts[0] ||
    listed(portalEntries().employee, host) ||
    listed(portalEntries().admin, host)
  )
    return null;
  const url = new URL(request.url);
  if (
    url.pathname !== '/' &&
    !/^\/(login|chatflow|runtime-console|workspace|employees|automation)(\/|$)/.test(
      url.pathname,
    )
  )
    return null;
  // This deployment's own entries, else the shared public ones.
  const destination = new URL(
    `https://${portal.kind === 'platform_admin' ? adminPortalAuthority() : employeePortalAuthority()}`,
  );
  destination.pathname = url.pathname;
  destination.search = safeNavigationQuery(url);
  return destination;
}
