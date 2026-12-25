import {
  deploymentProfile,
  portalOrigins,
  productionPortalConfiguration,
} from './deployment.ts';

/** Built-in entries of the shared deployment. */
export const builtInEmployeeHosts = ['allrice.bplabs.xyz'];
export const builtInAdminHosts = [
  'allrice-admin.bplabs.xyz',
  'allrice-admin.traditionow.ai',
  'allrice-dsh.bplabs.xyz',
  'allrice-dsh.traditionow.ai',
];

/** Historical employee bookmarks still redirect to the current portal. */
export const legacyEmployeeHosts = {
  snow: [
    'allrice-snow.bplabs.xyz',
    'allrice-snow.traditionow.ai',
    'allrice.traditionow.ai',
    'rice.traditionow.ai',
  ],
  drink: ['allrice-drink.bplabs.xyz', 'allrice-drink.traditionow.ai'],
};

/** Loopback hosts; ALLRICE_LOCAL_PORTAL decides what they serve. */
export const loopbackHosts = ['localhost', '127.0.0.1', '::1'];

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const namePattern = new RegExp(`^${label}(?:\\.${label})*$`);
const ipv6Pattern = /^\[[0-9a-f:.]+\]$/;
// A DNS name or a bracketed IPv6 address, then an optional port.
const entryPattern = new RegExp(
  `^(${label}(?:\\.${label})*|\\[[0-9a-f:.]+\\])(?::([0-9]{1,5}))?$`,
);

/** The canonical hostname, or null when `host` is not one: a lowercase DNS name
 * already in canonical form (plain IPv4 included), or an IPv6 address in brackets,
 * returned compressed and without them. */
const parsedHost = (host: string) => {
  const ipv6 = ipv6Pattern.test(host);
  if (!ipv6 && !namePattern.test(host)) return null;
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return ipv6 ? hostname.slice(1, -1) : hostname === host ? host : null;
  } catch {
    return null;
  }
};

/** A hostname as the portal compares it: IPv6 compressed without brackets, so
 * equivalent spellings compare equal; '' (matching no entry) for anything that is
 * not strictly a host: whitespace, userinfo, paths, other IPv4 spellings. */
export const canonicalHost = (host: string) => parsedHost(host) ?? '';

/** Portal entries a deployment adds for its own domain: comma separated
 * `host[:port]` (a DNS name, or an IPv6 address bare or in brackets). `host` is
 * compared with a request's canonical host; `authority` builds links to the entry. */
export function configuredPortalEntries(variable: string, env = process.env) {
  return (env[variable] ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .map((entry) => {
      const bareIpv6 =
        !entry.startsWith('[') && entry.indexOf(':') !== entry.lastIndexOf(':');
      const match = entryPattern.exec(bareIpv6 ? `[${entry}]` : entry);
      const host = match?.[1] ? parsedHost(match[1]) : null;
      const port = match?.[2] === undefined ? null : Number(match[2]);
      if (!host || (port !== null && (port < 1 || port > 65535)))
        throw Error(
          `${variable}: "${entry}" is not a host name with an optional port`,
        );
      if (loopbackHosts.includes(host))
        throw Error(
          `${variable}: "${entry}" is a loopback host; ALLRICE_LOCAL_PORTAL decides what it serves`,
        );
      return {
        host,
        authority: `${host.includes(':') ? `[${host}]` : host}${port && port !== 443 ? `:${port}` : ''}`,
      };
    });
}

/** Both lists, checked: every entry parses, and no host is both an employee and
 * an admin entry, built-in ones included (the employee entry would win and the
 * admin one would never open). The portal reads them through this on every
 * request, so a bad list never serves; the server also checks it at startup. */
export function portalEntries(env = process.env) {
  const employee = configuredPortalEntries(
    'ALLRICE_EMPLOYEE_PORTAL_HOSTS',
    env,
  );
  const admin = configuredPortalEntries('ALLRICE_ADMIN_PORTAL_HOSTS', env);
  const employeeHosts = [
    ...builtInEmployeeHosts,
    ...employee.map((entry) => entry.host),
  ];
  const both = [
    ...new Set([...builtInAdminHosts, ...admin.map((entry) => entry.host)]),
  ].filter((host) => employeeHosts.includes(host));
  if (both.length)
    throw Error(
      `portal hosts listed as both employee and admin entries: ${both.join(', ')}`,
    );
  return { employee, admin };
}

// Formal installations use only the two signed, canonical public origins.
export function deploymentPortal(env = process.env) {
  if (deploymentProfile(env) === 'dev') return null;
  const configuration = productionPortalConfiguration(env);
  return { mode: configuration.mode, ...portalOrigins(configuration) };
}

export function productionPortalOrigin(
  host: string | null | undefined,
  env = process.env,
) {
  const portal = deploymentPortal(env);
  if (
    !portal ||
    typeof host !== 'string' ||
    !entryPattern.test(host.toLowerCase())
  )
    return null;
  const origin = URL.parse(`https://${host}`)?.origin;
  return origin && [portal.employeeOrigin, portal.adminOrigin].includes(origin)
    ? origin
    : null;
}

export function previewPortalOrigins(env = process.env) {
  const portal = deploymentPortal(env);
  if (portal) return portal;
  const entries = portalEntries(env);
  return {
    employeeOrigin: new URL(
      env.ALLRICE_PUBLIC_URL ??
        `https://${entries.employee[0]?.authority ?? builtInEmployeeHosts[0]}`,
    ).origin,
    adminOrigin: new URL(
      env.ALLRICE_ADMIN_PUBLIC_URL ??
        `https://${entries.admin[0]?.authority ?? builtInAdminHosts[0]}`,
    ).origin,
  };
}

export function browserSessionCookieName(env = process.env) {
  return deploymentProfile(env) === 'dev'
    ? 'allrice_session'
    : '__Host-allrice_session';
}

export function readBrowserSessionCookie(
  raw: string | null | undefined,
  env = process.env,
) {
  const prefix = browserSessionCookieName(env) + '=';
  const matches = String(raw ?? '')
    .split(';')
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(prefix));
  if (matches.length !== 1) return undefined;
  const token = matches[0]!.slice(prefix.length);
  return /^[A-Za-z0-9_-]{16,4096}$/.test(token) ? token : undefined;
}
