export interface PortalEntry {
  /** Canonical hostname (IPv6 without brackets), compared with a request's. */
  host: string;
  /** host[:port] as a URL authority (an IPv6 address in brackets), for links. */
  authority: string;
}
export const builtInEmployeeHosts: readonly string[];
export const builtInAdminHosts: readonly string[];
export const loopbackHosts: readonly string[];
export const legacyEmployeeHosts: Readonly<
  Record<'snow' | 'drink', readonly string[]>
>;
export function canonicalHost(host: string): string;
export function configuredPortalEntries(
  variable: string,
  env?: Record<string, string | undefined>,
): PortalEntry[];
export function portalEntries(env?: Record<string, string | undefined>): {
  employee: PortalEntry[];
  admin: PortalEntry[];
};

export interface DeploymentPortal {
  mode: 'single' | 'split';
  employeeOrigin: string;
  adminOrigin: string;
}
type Environment = Record<string, string | undefined>;
export function deploymentPortal(env?: Environment): DeploymentPortal | null;
export function productionPortalOrigin(
  host: string | null | undefined,
  env?: Environment,
): string | null;
export function previewPortalOrigins(
  env?: Environment,
): Pick<DeploymentPortal, 'employeeOrigin' | 'adminOrigin'>;
export function browserSessionCookieName(env?: Environment): string;
export function readBrowserSessionCookie(
  raw: string | null | undefined,
  env?: Environment,
): string | undefined;
