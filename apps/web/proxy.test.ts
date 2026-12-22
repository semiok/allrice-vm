import { NextRequest } from 'next/server';
import { accountDocumentRoutingHeader } from '@allrice/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isBridgeDeviceApiPath,
  isBridgeRuntimeAssetPath,
  proxy,
} from './proxy.js';
import { createPortalSession } from './lib/portal/session';
import { resolvePortal } from './lib/portal/config';

it('keeps the marked admin root on the React portal entry', () => {
  vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
  try {
    const host = 'allrice-admin.bplabs.xyz';
    const response = proxy(
      new NextRequest('https://' + host + '/', {
        headers: { host, [accountDocumentRoutingHeader]: '1' },
      }),
    );
    expect(response.headers.get('x-middleware-next')).toBe('1');
    const forwarded = response.headers.get('x-middleware-override-headers');
    expect(forwarded?.split(',')).toContain('host');
    expect(forwarded?.split(',')).not.toContain(accountDocumentRoutingHeader);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('installation maintenance machine boundary', () => {
  it('passes only exact methods to installation-key authentication without a browser cookie', () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
    try {
      for (const host of ['allrice.bplabs.xyz', 'allrice-admin.bplabs.xyz']) {
        for (const [path, methods] of [
          ['/api/v1/maintenance/connection', ['GET']],
          ['/api/v1/maintenance/reports', ['GET', 'POST']],
        ] as const) {
          for (const method of methods) {
            const request = new NextRequest(`https://${host}${path}`, {
              method,
              headers: { host },
            });
            expect(request.cookies.size).toBe(0);
            expect(proxy(request).headers.get('x-middleware-next')).toBe('1');
          }
          for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD'])
            expect(
              proxy(
                new NextRequest(`https://${host}${path}`, {
                  method,
                  headers: { host },
                }),
              ).status,
            ).toBe(401);
          expect(
            proxy(
              new NextRequest(`https://${host}${path}/extra`, {
                headers: { host },
              }),
            ).status,
          ).toBe(401);
        }
        expect(
          proxy(
            new NextRequest(`https://${host}/api/v1/maintenance/connection`, {
              method: 'POST',
              headers: { host },
            }),
          ).status,
        ).toBe(401);
        expect(
          proxy(
            new NextRequest(
              `https://${host}/api/v1/admin/technical-assistant/maintenance/reports`,
              { headers: { host } },
            ),
          ).status,
        ).toBe(401);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('Rice Bridge portal boundary', () => {
  it('exempts only fixed read-only runtime software URLs', () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
    try {
      const valid = `/api/v1/bridge/runtime-assets/v1/linux-amd64/${'a'.repeat(64)}.docker.tar.gz`;
      expect(isBridgeRuntimeAssetPath(valid)).toBe(true);
      for (const host of ['allrice.bplabs.xyz', 'allrice-admin.bplabs.xyz']) {
        for (const method of ['GET', 'HEAD']) {
          const response = proxy(
            new NextRequest(`https://${host}${valid}`, {
              method,
              headers: { host },
            }),
          );
          expect(response.status).toBe(200);
        }
        expect(
          proxy(
            new NextRequest(`https://${host}${valid}`, {
              method: 'POST',
              headers: { host },
            }),
          ).status,
        ).toBe(401);
      }
      for (const invalid of [
        valid + '/extra',
        valid.replace('amd64', 'x64'),
        valid.replace('v1/', 'v2/'),
        valid.replace('a'.repeat(64), 'not-a-hash'),
        '/api/v1/bridge/runtime-assets/v1/linux-amd64/../.env',
      ])
        expect(isBridgeRuntimeAssetPath(invalid)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('lets device-credential routes reach their Bearer-token handlers', () => {
    expect(isBridgeDeviceApiPath('/api/v1/bridge/device/pair')).toBe(true);
    expect(
      isBridgeDeviceApiPath(
        '/api/v1/bridge/device/commands/6f9619ff-8b86-d011-b42d-00cf4fc964ff/complete',
      ),
    ).toBe(true);
    expect(
      isBridgeDeviceApiPath('/api/v1/bridge/device/workspace-selections/next'),
    ).toBe(true);
    expect(
      isBridgeDeviceApiPath(
        '/api/v1/bridge/device/workspace-selections/6f9619ff-8b86-d011-b42d-00cf4fc964ff/complete',
      ),
    ).toBe(true);
  });

  it('passes terminal device revalidation to its Bearer handler without a browser cookie', () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
    try {
      const path = '/api/v1/bridge/device/terminals/authorize';
      expect(isBridgeDeviceApiPath(path)).toBe(true);
      for (const host of ['allrice.bplabs.xyz', 'allrice-snow.bplabs.xyz']) {
        const request = new NextRequest(`https://${host}${path}`, {
          method: 'POST',
          headers: { host, authorization: 'Bearer synthetic-device-token' },
        });
        expect(request.cookies.size).toBe(0);
        expect(proxy(request).headers.get('x-middleware-next')).toBe('1');
        for (const other of [
          '/api/v1/bridge/device/terminals',
          path + '/extra',
          path + '-extra',
          '/api/v1/workbench-terminal/authorize',
          '/api/v1/bridge/devices',
        ]) {
          expect(isBridgeDeviceApiPath(other)).toBe(false);
          expect(
            proxy(
              new NextRequest(`https://${host}${other}`, {
                method: 'POST',
                headers: {
                  host,
                  authorization: 'Bearer synthetic-device-token',
                },
              }),
            ).status,
          ).toBe(401);
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps browser device management behind the portal session', () => {
    expect(isBridgeDeviceApiPath('/api/v1/bridge/browser-workspaces')).toBe(
      true,
    );
    expect(
      isBridgeDeviceApiPath('/api/v1/bridge/browser-workspaces/capture'),
    ).toBe(true);
    expect(
      isBridgeDeviceApiPath('/api/v1/bridge/browser-workspaces/extra'),
    ).toBe(false);
    expect(
      isBridgeDeviceApiPath('/api/v1/bridge/browser-workspaces-extra'),
    ).toBe(false);
    expect(isBridgeDeviceApiPath('/api/v1/bridge/pairings')).toBe(false);
    expect(isBridgeDeviceApiPath('/api/v1/bridge/devices')).toBe(false);
    expect(isBridgeDeviceApiPath('/api/v1/bridge/devices/device-id')).toBe(
      false,
    );
  });

  it('only exempts exact governed device endpoints, never management or arbitrary actions', () => {
    const prefix = '/api/v1/bridge/device/operations';
    expect(isBridgeDeviceApiPath(`${prefix}/next`)).toBe(true);
    expect(isBridgeDeviceApiPath('/api/v1/bridge/device/runtime-profile')).toBe(
      true,
    );
    for (const action of [
      'start',
      'heartbeat',
      'output',
      'receipts',
      'service',
      'budget',
      'network',
    ]) {
      const path = `${prefix}/6f9619ff-8b86-d011-b42d-00cf4fc964ff/${action}`;
      expect(isBridgeDeviceApiPath(path)).toBe(true);
      for (const host of ['allrice.bplabs.xyz', 'allrice-snow.bplabs.xyz']) {
        const response = proxy(
          new NextRequest(`https://${host}${path}`, {
            method: 'POST',
            headers: { host, authorization: 'Bearer synthetic-device-token' },
          }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
    }
    for (const suffix of [
      '../devices',
      'foo/start',
      '6f9619ff-8b86-d011-b42d-00cf4fc964ff/approve',
      '6f9619ff-8b86-d011-b42d-00cf4fc964ff/budget/extra',
      '6f9619ff-8b86-d011-b42d-00cf4fc964ff/network-extra',
      'foo/budget',
      'foo/network',
      'next/extra',
    ])
      expect(isBridgeDeviceApiPath(`${prefix}/${suffix}`)).toBe(false);
  });
});

describe('portal authentication response boundary', () => {
  it('passes cookie-less binary transfer requests to device token and lease validation', () => {
    const id = '11111111-2222-4333-8444-555555aaaaaa';
    for (const host of ['allrice.bplabs.xyz', 'allrice-snow.bplabs.xyz']) {
      for (const kind of ['command', 'operation']) {
        const path = `/api/v1/bridge/device/file-transfers/${kind}/${id}`;
        for (const [method, query] of [
          ['GET', '?action=authorize'],
          ['GET', '?action=download'],
          ['POST', ''],
        ]) {
          const request = new NextRequest(`https://${host}${path}${query}`, {
            method,
            headers: {
              host,
              authorization: 'Bearer synthetic-device-token',
              'x-allrice-lease': '22222222-2222-4222-8222-222222222222',
            },
          });
          expect(request.cookies.size).toBe(0);
          const response = proxy(request);
          expect(response.status).toBe(200);
          expect(response.headers.get('x-middleware-next')).toBe('1');
          expect(response.headers.get('location')).toBeNull();
        }
        expect(isBridgeDeviceApiPath(path.replace(id, id.toUpperCase()))).toBe(
          true,
        );
      }
    }
  });

  it('keeps malformed transfers and user pairing management behind portal login', () => {
    const id = '11111111-2222-4333-8444-555555aaaaaa';
    const prefix = '/api/v1/bridge/device/file-transfers';
    const paths = [
      prefix,
      `${prefix}/command`,
      `${prefix}/commands/${id}`,
      `${prefix}/COMMAND/${id}`,
      `${prefix}/unknown/${id}`,
      `${prefix}/command/not-a-uuid`,
      `${prefix}/command/11111111-2222-0333-8444-555555aaaaaa`,
      `${prefix}/command/11111111-2222-4333-7444-555555aaaaaa`,
      `${prefix}/command/11111111-2222-4333-8444-555555aaaaag`,
      `${prefix}/command/${id.replaceAll('-', '')}`,
      `${prefix}/command/${id}a`,
      `${prefix}/command/${id}/extra`,
      `${prefix}/operation/${id}/extra`,
      `/api/v1/bridge/device/file-transfers-extra/command/${id}`,
      '/api/v1/bridge/pairings',
      '/api/v1/bridge/devices',
      `/api/v1/bridge/devices/${id}/settings`,
      `/api/v1/bridge/devices/${id}/workspace-selection`,
      '/api/v1/bridge/files',
    ];
    for (const path of paths) {
      expect(isBridgeDeviceApiPath(path)).toBe(false);
      for (const host of ['allrice.bplabs.xyz', 'allrice-snow.bplabs.xyz']) {
        const request = new NextRequest(`https://${host}${path}`, {
          headers: { host, authorization: 'Bearer synthetic-device-token' },
        });
        expect(proxy(request).status).toBe(401);
      }
    }
  });

  it('passes signed file reads to token validation but keeps signing behind login', () => {
    const host = 'allrice.bplabs.xyz';
    const file = '/api/v1/files/11111111-1111-4111-8111-111111111111';
    expect(
      proxy(
        new NextRequest(`https://${host}${file}?token=opaque`, {
          headers: { host },
        }),
      ).status,
    ).toBe(200);
    expect(
      proxy(
        new NextRequest(`https://${host}${file}/sign`, { headers: { host } }),
      ).status,
    ).toBe(401);
  });
  it('keeps the retired invitation paths behind sign-in on the shared entry', () => {
    const host = 'allrice.bplabs.xyz';
    const page = proxy(
      new NextRequest(`https://${host}/accept-invitation?token=invite`, {
        headers: { host },
      }),
    );
    expect(new URL(page.headers.get('location')!).pathname).toBe('/login');
    expect(
      proxy(
        new NextRequest(`https://${host}/api/v1/auth/invitations/accept`, {
          method: 'POST',
          headers: { host },
        }),
      ).status,
    ).toBe(401);
  });
  it('uses database sessions on the shared entry without binding everyone to Snow', () => {
    const host = 'allrice.bplabs.xyz';
    expect(resolvePortal(host)).toBeNull();
    const query = '?workspaceId=00000000-0000-4000-8000-000000000001';
    for (const path of ['/chatflow', '/chatflow/4.0', '/chatflow/4.0/account'])
      expect(
        proxy(
          new NextRequest(`https://${host}${path}${query}`, {
            headers: { host },
          }),
        ).headers.get('x-middleware-next'),
      ).toBe('1');
    const unsigned = proxy(
      new NextRequest(`https://${host}/${query}`, { headers: { host } }),
    );
    expect(
      new URL(unsigned.headers.get('location')!).searchParams.get('next'),
    ).toBe('/' + query);
    expect(
      proxy(
        new NextRequest(`https://${host}/api/v1/auth/session`, {
          headers: { host },
        }),
      ).status,
    ).toBe(401);
    expect(
      proxy(
        new NextRequest(`https://${host}/chatflow`, {
          headers: { host, cookie: 'allrice_session=db-token' },
        }),
      ).status,
    ).toBe(200);
    expect(
      proxy(
        new NextRequest(`https://${host}/api/v1/bridge/device/heartbeat`, {
          headers: { host },
        }),
      ).status,
    ).toBe(200);
  });
  let originalPortalAuthEnabled: string | undefined;

  beforeEach(() => {
    originalPortalAuthEnabled = process.env.ALLRICE_PORTAL_AUTH_ENABLED;
    process.env.ALLRICE_PORTAL_AUTH_ENABLED = '1';
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalPortalAuthEnabled === undefined) {
      delete process.env.ALLRICE_PORTAL_AUTH_ENABLED;
    } else {
      process.env.ALLRICE_PORTAL_AUTH_ENABLED = originalPortalAuthEnabled;
    }
  });

  it('passes only personal device settings to owner-checked handlers; blocks shared management', () => {
    vi.stubEnv(
      'ALLRICE_PORTAL_SESSION_SECRET',
      'synthetic-portal-secret-with-more-than-32-characters',
    );
    const host = 'allrice-snow.bplabs.xyz';
    const session = createPortalSession({
      portal: resolvePortal(host)!,
      subject: 'test',
      organizationId: 'test-org',
      workspaceId: 'test-workspace',
    });
    const headers = { host, cookie: `allrice_portal_session=${session.value}` };
    expect(
      proxy(new NextRequest(`https://${host}/api/v1/admin/mcp`, { headers }))
        .status,
    ).toBe(403);
    for (const path of [
      '/api/v1/admin/local-mcp',
      '/api/v1/admin/local-browser',
    ]) {
      expect(
        proxy(new NextRequest(`https://${host}${path}`, { headers })).status,
      ).toBe(200);
      expect(
        proxy(new NextRequest(`https://${host}${path}`, { headers: { host } }))
          .status,
      ).toBe(401);
    }
    for (const path of [
      '/api/v1/admin/mcp',
      '/api/v1/admin/browser-control',
      '/api/v1/admin/mcp-extra',
      '/api/v1/admin/local-browser/extra',
      '/api/v1/admin/local-browser-extra',
      '/api/v1/admin/mcp/extra',
      '/api/v1/admin/local-mcp-extra',
      '/api/v1/admin/local-mcp/extra',
      '/api/v1/admin/browser-control-extra',
      '/api/v1/admin/browser-control/extra',
      '/api/v1/admin/platform-employees',
      '/api/v1/admin/model-governance',
    ])
      expect(
        proxy(new NextRequest(`https://${host}${path}`, { headers })).status,
      ).toBe(403);
    expect(
      proxy(
        new NextRequest(`https://${host}/api/v1/admin/mcp`, {
          headers: { host },
        }),
      ).status,
    ).toBe(401);
    expect(
      proxy(
        new NextRequest('https://allrice-drink.bplabs.xyz/api/v1/admin/mcp', {
          headers: { ...headers, host: 'allrice-drink.bplabs.xyz' },
        }),
      ).status,
    ).toBe(401);
  });

  it('redirects anonymous tenant navigation but keeps its initial API failure as JSON', async () => {
    const origin = 'https://allrice-snow.bplabs.xyz';
    const headers = { host: 'allrice-snow.bplabs.xyz' };

    const navigation = proxy(
      new NextRequest(`${origin}/automation`, { headers }),
    );
    expect(navigation.status).toBe(307);
    expect(navigation.headers.get('location')).toBe(
      'https://allrice.bplabs.xyz/automation',
    );

    const capabilities = proxy(
      new NextRequest(`${origin}/api/v1/saas/capabilities`, { headers }),
    );
    expect(capabilities.status).toBe(401);
    expect(capabilities.headers.get('location')).toBeNull();
    expect(capabilities.headers.get('content-type')).toContain(
      'application/json',
    );
    await expect(capabilities.json()).resolves.toMatchObject({
      error: {
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Authentication required',
        retryable: false,
      },
    });
  });

  it('recognizes Drink as an isolated tenant portal', () => {
    const origin = 'https://allrice-drink.bplabs.xyz';
    const navigation = proxy(
      new NextRequest(`${origin}/chatflow`, {
        headers: { host: 'allrice-drink.bplabs.xyz' },
      }),
    );
    expect(navigation.status).toBe(307);
    expect(navigation.headers.get('location')).toBe(
      'https://allrice.bplabs.xyz/chatflow',
    );
  });
});

describe('legacy navigation compatibility', () => {
  it('moves HTML links with their exact path/query, while keeping devices, OAuth, SSE and signed downloads on their original origin', () => {
    vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
    try {
      for (const host of [
        'allrice-snow.bplabs.xyz',
        'allrice-drink.bplabs.xyz',
        'allrice-dsh.bplabs.xyz',
      ]) {
        for (const path of [
          '/chatflow?session=kept&employee=rice',
          '/runtime-console?view=activity',
          '/workspace/mcp?connectionId=kept',
        ]) {
          const response = proxy(
            new NextRequest(`https://${host}${path}`, { headers: { host } }),
          );
          expect(response.headers.get('location')).toBe(
            `https://${host === 'allrice-dsh.bplabs.xyz' ? 'allrice-admin' : 'allrice'}.bplabs.xyz${path}`,
          );
        }
        for (const path of [
          '/api/v1/bridge/device/heartbeat',
          '/api/v1/connections/callback?state=kept&code=kept',
          '/api/v1/runs/run/events',
          '/api/v1/files/11111111-1111-4111-8111-111111111111?token=kept',
        ]) {
          expect(
            proxy(
              new NextRequest(`https://${host}${path}`, { headers: { host } }),
            ).headers.get('location'),
          ).toBeNull();
        }
      }
      expect(
        proxy(
          new NextRequest('https://allrice-snow.bplabs.xyz/chatflow', {
            method: 'POST',
            headers: { host: 'allrice-snow.bplabs.xyz' },
          }),
        ).headers.get('location'),
      ).not.toContain('https://allrice.bplabs.xyz');
      expect(
        proxy(
          new NextRequest('https://dsh.pblabs.xyz/chatflow', {
            headers: { host: 'dsh.pblabs.xyz' },
          }),
        ).status,
      ).toBe(421);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it('drops credentials in legacy navigation', () => {
  const host = 'allrice-snow.bplabs.xyz';
  const response = proxy(
    new NextRequest(
      `https://${host}/chatflow?session=kept&password=not-forwarded&sessionToken=not-forwarded&access_token=not-forwarded&next=%2Fworkspace%3Ftoken%3Dnot-forwarded`,
      { headers: { host } },
    ),
  );
  const location = new URL(response.headers.get('location')!);
  expect(location.searchParams.get('session')).toBe('kept');
  expect(location.searchParams.get('next')).toBe('/workspace');
  expect(location.href).not.toContain('not-forwarded');
});

it('keeps the admin login on its own host and removes the console from the employee entry', () => {
  vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
  try {
    const adminHost = 'allrice-admin.bplabs.xyz';
    const login = proxy(
      new NextRequest(`https://${adminHost}/login`, {
        headers: { host: adminHost },
      }),
    );
    expect(login.headers.get('location')).toBeNull();
    expect(login.status).toBe(200);
    const console = proxy(
      new NextRequest(`https://${adminHost}/runtime-console`, {
        headers: { host: adminHost },
      }),
    );
    expect(console.headers.get('location')).toBe(`https://${adminHost}/login`);
    // Platform admin host never preserves /chatflow* next or serves employee pages.
    expect(
      proxy(
        new NextRequest(`https://${adminHost}/chatflow/4.0`, {
          headers: { host: adminHost },
        }),
      ).headers.get('location'),
    ).toBe(`https://${adminHost}/login`);
    vi.stubEnv(
      'ALLRICE_PORTAL_SESSION_SECRET',
      'synthetic-portal-secret-with-more-than-32-characters',
    );
    const adminSession = createPortalSession({
      portal: resolvePortal(adminHost)!,
      subject: 'platform-admin',
      organizationId: 'platform-org',
      workspaceId: 'platform-ws',
    });
    for (const employeePath of ['/chatflow', '/chatflow/4.0']) {
      expect(
        proxy(
          new NextRequest(`https://${adminHost}${employeePath}`, {
            headers: {
              host: adminHost,
              cookie: `allrice_portal_session=${adminSession.value}`,
            },
          }),
        ).headers.get('location'),
      ).toBe(`https://${adminHost}/runtime-console`);
    }
    const tenant = proxy(
      new NextRequest(
        'https://allrice.bplabs.xyz/runtime-console?view=activity',
        {
          headers: {
            host: 'allrice.bplabs.xyz',
            cookie: 'allrice_session=old-admin-cookie',
          },
        },
      ),
    );
    expect(tenant.headers.get('location')).toBe('https://allrice.bplabs.xyz/');
    // A deployment's own employee entry removes the console the same way.
    vi.stubEnv('ALLRICE_EMPLOYEE_PORTAL_HOSTS', 'a.bplabs.xyz');
    expect(
      proxy(
        new NextRequest('https://a.bplabs.xyz/runtime-console', {
          headers: { host: 'a.bplabs.xyz' },
        }),
      ).headers.get('location'),
    ).toBe('https://a.bplabs.xyz/');
  } finally {
    vi.unstubAllEnvs();
  }
});
