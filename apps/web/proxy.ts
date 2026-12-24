import { referenceShortLinkPath } from './lib/portal/navigation-query';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { accountDocumentRoutingHeader } from '@allrice/contracts';

import {
  authenticationRequiredProblem,
  authorizationDeniedProblem,
} from './lib/api-problem';
import {
  isUnifiedPortalHost,
  legacyPortalNavigation,
  portalAuthEnabled,
  resolvePortal,
  isEmployeePortalHost,
  isSinglePortalHost,
  isAdminConsolePath,
} from './lib/portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from './lib/portal/session';

import {
  browserSessionCookieName,
  deploymentPortal,
  productionPortalOrigin,
} from './server/portal-hosts.mjs';

const publicPaths = new Set([
  // Opaque state only relays to the originating tenant; that callback verifies
  // its own live member session before exchanging a code.
  '/api/v1/connections/github/callback',
  '/login',
  '/api/v1/auth/login',
  '/api/health/live',
  '/api/health/ready',
  '/brand/allrice-icon-v1.svg',
  '/brand/apple-touch-icon-v1.png',
]);

const legacyWorkbenchEntries = new Set([
  '/chatflow',
  '/chatflow/4.0',
  '/chatflow/4.0/account',
]);

const bridgeDevicePaths = new Set([
  '/api/v1/bridge/folder-triggers',
  '/api/v1/bridge/folder-triggers/events',
  '/api/v1/bridge/folder-triggers/observations',
  '/api/v1/bridge/device/pair',
  '/api/v1/bridge/device/heartbeat',
  '/api/v1/bridge/device/status',
  '/api/v1/bridge/device/grants',
  '/api/v1/bridge/device/commands/next',
  '/api/v1/bridge/device/workspace-selections/next',
  '/api/v1/bridge/device/revoke',
  '/api/v1/bridge/device/runtime-profile',
  '/api/v1/bridge/device/terminals/authorize',
  '/api/v1/bridge/device/operations/next',
  '/api/v1/bridge/browser-workspaces',
  '/api/v1/bridge/browser-workspaces/capture',
]);

export function isBridgeDeviceApiPath(pathname: string) {
  return (
    bridgeDevicePaths.has(pathname) ||
    // Execution control uses the same device token and attempt lease as start.
    // Requiring a browser cookie here prevents the packaged Bridge from running.
    /^\/api\/v1\/bridge\/device\/operations\/[0-9a-f-]{36}\/(start|heartbeat|output|receipts|service|budget|network)$/.test(
      pathname,
    ) ||
    // Binary transfers validate their own device token, lease and live owner.
    /^\/api\/v1\/bridge\/device\/file-transfers\/(command|operation)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(
      pathname,
    ) ||
    /^\/api\/v1\/bridge\/device\/commands\/[^/]+\/complete$/.test(pathname) ||
    /^\/api\/v1\/bridge\/device\/workspace-selections\/[^/]+\/complete$/.test(
      pathname,
    )
  );
}

export function isBridgeRuntimeAssetPath(pathname: string) {
  return /^\/api\/v1\/bridge\/runtime-assets\/v1\/linux-(amd64|arm64)\/[a-f0-9]{64}\.docker\.tar\.gz$/.test(
    pathname,
  );
}

export function proxy(request: NextRequest) {
  const gate = portalGate(request);
  if (gate) return gate;
  if (
    request.nextUrl.pathname === '/' &&
    request.headers.get(accountDocumentRoutingHeader) === '1' &&
    resolvePortal(request.headers.get('host'))?.kind === 'platform_admin'
  ) {
    const headers = new Headers(request.headers);
    headers.delete(accountDocumentRoutingHeader);
    return NextResponse.next({ request: { headers } });
  }
  return NextResponse.next();
}

export function portalGate(request: NextRequest) {
  const destination = legacyPortalNavigation(request);
  if (destination) {
    const response = NextResponse.redirect(destination);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  }
  const host = request.headers.get('host');
  const origin = productionPortalOrigin(host);
  if (deploymentPortal() && !origin)
    return new NextResponse('Unknown AllRice portal host', { status: 421 });
  const base = origin ?? request.url;
  const unified = isUnifiedPortalHost(host);
  const adminPath = isAdminConsolePath(request.nextUrl.pathname);
  if (isEmployeePortalHost(host) && adminPath)
    return NextResponse.redirect(new URL('/', base));
  if (!portalAuthEnabled() && !unified) return undefined;

  const portal = resolvePortal(request.headers.get('host'));
  if (!portal && !unified) {
    return new NextResponse('Unknown AllRice portal host', { status: 421 });
  }

  // These GET handlers only redirect. The resulting root document owns login
  // and publication so a bookmark reaches the canonical URL before sign-in.
  if (
    request.method === 'GET' &&
    (unified || portal?.kind === 'tenant') &&
    legacyWorkbenchEntries.has(request.nextUrl.pathname)
  )
    return undefined;

  if (
    publicPaths.has(request.nextUrl.pathname) ||
    // Relay admits only these GETs; final publication requires the initiating login.
    (request.method === 'GET' &&
      (request.nextUrl.pathname === '/api/v1/mcp/oauth/feishu/callback' ||
        request.nextUrl.pathname === '/api/v1/mcp/oauth/composio/callback')) ||
    // The short-link route authenticates the revision and preserves browser origin.
    (request.method === 'GET' &&
      referenceShortLinkPath.test(request.nextUrl.pathname)) ||
    // Machine endpoints verify their installation key, never a browser cookie.
    (request.method === 'GET' &&
      request.nextUrl.pathname === '/api/v1/maintenance/connection') ||
    (['GET', 'POST'].includes(request.method) &&
      request.nextUrl.pathname === '/api/v1/maintenance/reports') ||
    // Immutable public software; the handler checks the fixed release whitelist
    // and real bytes. No member data or arbitrary filesystem URL is exposed.
    (['GET', 'HEAD'].includes(request.method) &&
      isBridgeRuntimeAssetPath(request.nextUrl.pathname)) ||
    // Downloads validate their own scoped, expiring storage token. The sign
    // endpoint remains protected by the current database session.
    (['GET', 'HEAD'].includes(request.method) &&
      /^\/api\/v1\/files\/[0-9a-f-]{36}$/.test(request.nextUrl.pathname)) ||
    isBridgeDeviceApiPath(request.nextUrl.pathname)
  ) {
    return undefined;
  }

  // This is only a navigation gate. Every API verifies the database session and
  // current authority; possession of a cookie never grants platform admin access.
  if (unified) {
    if (request.cookies.get(browserSessionCookieName())?.value)
      return undefined;
    if (request.nextUrl.pathname.startsWith('/api/'))
      return authenticationRequiredProblem();
    const login = new URL('/login', base);
    if (adminPath && isSinglePortalHost(host))
      login.searchParams.set('view', 'admin');
    if (request.nextUrl.pathname !== '/login')
      login.searchParams.set(
        'next',
        request.nextUrl.pathname + request.nextUrl.search,
      );
    return NextResponse.redirect(login);
  }
  if (!portal)
    return new NextResponse('Unknown AllRice portal host', { status: 421 });

  const session = verifyPortalSession(
    request.cookies.get(portalSessionCookieName)?.value,
    portal,
  );
  if (session) {
    // Personal device endpoints validate current membership and device ownership.
    // Shared environment management remains platform-only.
    const tenantManagement = [
      '/api/v1/admin/local-mcp',
      '/api/v1/admin/local-browser',
    ].includes(request.nextUrl.pathname);
    const tenantForbidden =
      portal.kind === 'tenant' &&
      ((request.nextUrl.pathname.startsWith('/api/v1/admin') &&
        !tenantManagement) ||
        request.nextUrl.pathname.startsWith('/chatflow/employees') ||
        request.nextUrl.pathname.startsWith('/employees'));
    const adminEmployeeSurface =
      portal.kind === 'platform_admin' &&
      (request.nextUrl.pathname === '/chatflow' ||
        request.nextUrl.pathname.startsWith('/chatflow/'));
    if (tenantForbidden || adminEmployeeSurface) {
      if (request.nextUrl.pathname.startsWith('/api/')) {
        return authorizationDeniedProblem();
      }
      return NextResponse.redirect(new URL(portal.homePath, request.url));
    }
    return undefined;
  }

  if (request.nextUrl.pathname.startsWith('/api/')) {
    return authenticationRequiredProblem();
  }
  const login = new URL('/login', request.url);
  if (
    portal.kind !== 'platform_admin' &&
    (request.nextUrl.pathname === '/' ||
      request.nextUrl.pathname === '/chatflow/4.0' ||
      request.nextUrl.pathname.startsWith('/chatflow/4.0/') ||
      (request.nextUrl.pathname === '/chatflow' &&
        request.nextUrl.searchParams.has('workspaceId')))
  ) {
    login.searchParams.set(
      'next',
      request.nextUrl.pathname + request.nextUrl.search,
    );
  }
  return NextResponse.redirect(login);
}

export const config = {
  matcher: [
    // These routes run the portal gate before consuming their own bounded bodies.
    // Next Proxy otherwise buffers the entire request before the route runs.
    '/((?!_next/static|_next/image|favicon.ico|api/v1/d-entry/panels/[^/]+/materials/publications/?$|api/v1/d-entry/account/attachment/?$).*)',
  ],
};
