type Environment = Readonly<Record<string, string | undefined>>;

export type DeploymentProfile = 'dev' | 'cloud' | 'onprem';
export type PortalConfiguration =
  | { mode: 'split'; employeeOrigin: string; adminOrigin: string }
  | { mode: 'single'; origin: string };

export function deploymentProfile(
  env: Environment = process.env,
): DeploymentProfile {
  const profile = env.ALLRICE_DEPLOYMENT_PROFILE ?? 'dev';
  if (profile !== 'dev' && profile !== 'cloud' && profile !== 'onprem')
    throw Error('INVALID_DEPLOYMENT_PROFILE');
  return profile;
}

export function httpsPortalOrigin(value: string | undefined, name: string) {
  if (value) {
    const url = URL.parse(value);
    if (
      url?.protocol === 'https:' &&
      url.origin === value &&
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      return url;
  }
  throw Error('INVALID_PORTAL_ORIGIN: ' + name);
}

export function productionPortalConfiguration(
  env: Environment = process.env,
): PortalConfiguration {
  const employee = httpsPortalOrigin(
    env.ALLRICE_PUBLIC_URL,
    'ALLRICE_PUBLIC_URL',
  );
  if (env.ALLRICE_PORTAL_MODE === 'single') {
    if (
      env.ALLRICE_ADMIN_PUBLIC_URL &&
      env.ALLRICE_ADMIN_PUBLIC_URL !== employee.origin
    )
      throw Error('SINGLE_PORTAL_HAS_SEPARATE_ADMIN_ORIGIN');
    return { mode: 'single', origin: employee.origin };
  }
  if (env.ALLRICE_PORTAL_MODE === 'split') {
    const admin = httpsPortalOrigin(
      env.ALLRICE_ADMIN_PUBLIC_URL,
      'ALLRICE_ADMIN_PUBLIC_URL',
    );
    if (employee.hostname === admin.hostname)
      throw Error('SPLIT_PORTAL_REQUIRES_DISTINCT_HOSTS');
    return {
      mode: 'split',
      employeeOrigin: employee.origin,
      adminOrigin: admin.origin,
    };
  }
  throw Error('INVALID_PORTAL_MODE');
}

export function portalOrigins(configuration: PortalConfiguration) {
  return configuration.mode === 'single'
    ? {
        employeeOrigin: configuration.origin,
        adminOrigin: configuration.origin,
      }
    : {
        employeeOrigin: configuration.employeeOrigin,
        adminOrigin: configuration.adminOrigin,
      };
}

export function platformAdminEmails(env: Environment = process.env) {
  return new Set(
    (
      env.ALLRICE_PLATFORM_ADMIN_EMAILS ??
      (deploymentProfile(env) === 'dev' ? 'semiokshen@gmail.com' : '')
    )
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function installationAllows(
  capability: string,
  env: Environment = process.env,
) {
  return (
    deploymentProfile(env) === 'dev' ||
    (env.ALLRICE_INSTALLATION_CAPABILITIES ?? '')
      .split(',')
      .includes(capability)
  );
}

export function platformAdminLoginPath(next?: string) {
  const query = new URLSearchParams({ view: 'admin' });
  if (next) query.set('next', next);
  return '/login?' + query;
}
