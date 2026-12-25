import { platformAdminLoginPath } from '@allrice/contracts/deployment';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adminPortalAuthority,
  employeePortalAuthority,
  isEmployeePortalHost,
  isSinglePortalHost,
  isUnifiedPortalHost,
  legacyPortalNavigation,
  portalAccountKind,
} from './config';
import {
  browserSessionCookieName,
  productionPortalOrigin,
  readBrowserSessionCookie,
} from '../../server/portal-hosts.mjs';

afterEach(() => vi.unstubAllEnvs());

describe('installed portal', () => {
  it('uses only the single signed origin and makes admin a separate login intent', () => {
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'single');
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://ai.factory.internal:8443');
    vi.stubEnv('ALLRICE_EMPLOYEE_PORTAL_HOSTS', 'legacy.example.org');
    const host = 'ai.factory.internal:8443';

    expect(isSinglePortalHost(host)).toBe(true);
    expect(isUnifiedPortalHost(host)).toBe(true);
    expect(isEmployeePortalHost(host)).toBe(false);
    expect(portalAccountKind(host)).toBe('employee');
    expect(portalAccountKind(host, true)).toBe('platform_admin');
    const destination = '/runtime-console?view=governance';
    const login = new URL(
      platformAdminLoginPath(destination),
      'https://' + host,
    );
    expect(login.pathname).toBe('/login');
    expect(login.searchParams.get('next')).toBe(destination);
    expect(
      portalAccountKind(host, login.searchParams.get('view') === 'admin'),
    ).toBe('platform_admin');
    expect(employeePortalAuthority()).toBe(host);
    expect(adminPortalAuthority()).toBe(host);
    for (const unknown of [
      'allrice.bplabs.xyz',
      'localhost',
      'legacy.example.org',
      'ai.factory.internal',
    ]) {
      expect(productionPortalOrigin(unknown)).toBeNull();
      expect(portalAccountKind(unknown, true)).toBeUndefined();
    }
    expect(
      legacyPortalNavigation({
        url: 'https://allrice-snow.bplabs.xyz/chatflow',
        method: 'GET',
        headers: new Headers({ host: 'allrice-snow.bplabs.xyz' }),
      }),
    ).toBeNull();
  });

  it('binds split login authority to the host regardless of the view query', () => {
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'cloud');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'split');
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://app.customer.com');
    vi.stubEnv('ALLRICE_ADMIN_PUBLIC_URL', 'https://admin.customer.com');

    expect(portalAccountKind('app.customer.com', true)).toBe('employee');
    expect(portalAccountKind('admin.customer.com')).toBe('platform_admin');
    expect(productionPortalOrigin('[not::ipv6]')).toBeNull();
    const token = 'test-token-1234567890';
    expect(browserSessionCookieName()).toBe('__Host-allrice_session');
    expect(
      readBrowserSessionCookie('allrice_session=' + token),
    ).toBeUndefined();
    expect(readBrowserSessionCookie('__Host-allrice_session=' + token)).toBe(
      token,
    );
    expect(
      readBrowserSessionCookie(
        '__Host-allrice_session=' + token + '; __Host-allrice_session=' + token,
      ),
    ).toBeUndefined();
  });

  it('refuses an invalid or ambiguous production deployment', () => {
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'cloud');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'split');
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://app.customer.com');
    vi.stubEnv('ALLRICE_ADMIN_PUBLIC_URL', 'https://app.customer.com:8443');
    expect(() => portalAccountKind('app.customer.com')).toThrow(
      'SPLIT_PORTAL_REQUIRES_DISTINCT_HOSTS',
    );
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://app.customer.com/login');
    expect(() => employeePortalAuthority()).toThrow('INVALID_PORTAL_ORIGIN');
  });
});
