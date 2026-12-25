import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestContext } from '@allrice/contracts';
import {
  attachMcpHostedAccount,
  beginMcpOAuthAttempt,
  claimMcpOAuthAttempt,
  mcpOAuthStateHash,
  mcpServicesDeploymentConfiguration,
  mcpServiceScope,
  readMcpConnection,
  readMcpRuntimeConnections,
  readMcpServiceDirectory,
  readMcpServiceDirectoryForPublication,
  readMcpOAuthPublication,
  readMcpOAuthReturn,
  readMcpHostedCleanup,
  projectMcpServiceDirectory,
  publishMcpOAuthConnection,
  publishMcpServicesReply,
  revokeMcpConnection,
  readMcpServiceEmployees,
  readMcpServiceEmployeesForPublication,
  requireMcpOAuthLinkForPublication,
  setMcpServiceEmployees,
  seal,
} from '@allrice/database/mcp-services';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createReadPathProbe } from '../../../../packages/database/src/read-path-probe.fixture.ts';
import { transactionRetryCounts } from '../../../../packages/database/src/core/transaction-retries.ts';
import { mcpServiceQueryProbe } from '../../../../packages/database/src/mcp-services/query-probe.fixture.ts';
import {
  organizationFeishuSecretAAD,
  decryptFeishuCredentials,
  encryptFeishuCredentials,
} from './credentials.js';
import { createMcpServicesManagementHttp } from './management-http.js';
import { createMcpServicesOAuth } from './oauth/callback.js';

const org = '222daab2-ad2e-4629-ae24-07c2d5b5f743';
const origin = 'http://127.0.0.1:4000';
const key = '34'.repeat(32);
const signal = () => AbortSignal.timeout(15_000);
const hosted = ['notion', 'github', 'linear', 'gmail'] as const;
const config = {
  callbackOrigin: undefined,
  feishu: {
    appId: 'cli_virtual',
    secret: 'fixture-secret',
    credentialsKey: key,
  },
  hosted: {
    apiKey: 'virtual-api-key',
    entitySecret: 'virtual-entity-secret',
    apps: {
      notion: 'ac_notion',
      github: 'ac_github',
      linear: 'ac_linear',
      gmail: 'ac_gmail',
    },
  },
};
const tokenBody = {
  code: 0,
  access_token: 'fixture-user-token',
  expires_in: 30,
  refresh_token: 'fixture-refresh-token',
  refresh_token_expires_in: 1800,
  scope: 'offline_access docx:document:readonly',
};

type Fixture = Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
type Db = Fixture['db'];
type Reply = (
  request: IncomingMessage,
  body: Record<string, unknown>,
  response: ServerResponse,
) => Promise<unknown> | unknown;

async function startMock() {
  const handlers = new Map<string, Reply>();
  const errors: unknown[] = [];
  const calls: string[] = [];
  const server = createServer(async (request, response) => {
    const path = `${request.method} ${request.url}`;
    calls.push(path);
    try {
      const handler = handlers.get(path);
      if (!handler) throw new Error(`Unexpected fixture route ${path}`);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : {};
      const payload = await handler(request, body, response);
      if (response.destroyed || response.writableEnded) return;
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(payload));
    } catch (error) {
      errors.push(error);
      if (!response.destroyed) response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fetchProvider: typeof fetch = (input, init) => {
    const original = new URL(String(input));
    const target = new URL(
      original.pathname + original.search,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
    return fetch(target, init);
  };
  return {
    handlers,
    calls,
    errors,
    fetchProvider,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}

async function member(
  db: Db,
  organizationId: string,
  existing?: { context: RequestContext; person: boolean },
) {
  const context = existing?.context;
  const personId = existing?.person ? context!.actor.id : randomUUID();
  const loginSessionId = existing?.person ? context!.sessionId : randomUUID();
  const workspaceId =
    existing && !existing.person ? context!.workspaceId! : randomUUID();
  if (!existing?.person) {
    await db`insert into allrice_users(id,email,display_name,password_hash)
      values(${personId}, ${personId + '@example.test'}, 'Fixture owner', 'virtual-only')`;
    await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
      values(${loginSessionId}, ${personId}, ${createHash('sha256').update(personId).digest('hex')},
        now() + interval '1 hour')`;
  }
  if (!existing || existing.person)
    await db`insert into allrice_workspaces(id,organization_id,slug,name)
    values(${workspaceId}, ${organizationId}, ${workspaceId}, 'Workspace')`;
  await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
    values(${organizationId}, ${workspaceId}, ${personId}, 'member')`;
  return {
    actor: { type: 'user', id: personId },
    organizationId,
    workspaceId,
    sessionId: loginSessionId,
    requestId: randomUUID(),
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  } satisfies RequestContext;
}

async function employee(db: Db, ctx: RequestContext, name: string) {
  const { organizationId, workspaceId, personId } = mcpServiceScope(ctx);
  const definition = randomUUID(),
    version = randomUUID(),
    id = randomUUID();
  await db`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
    values(${definition}, ${organizationId}, ${workspaceId}, ${definition}, ${name})`;
  await db`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,
      name,model,system_prompt,capabilities,config_checksum)
    values(${version}, ${organizationId}, ${workspaceId}, ${definition}, 1,
      ${name}, 'fixture', '', '[]', ${'sha256:' + '0'.repeat(64)})`;
  await db`insert into allrice_employee_assignments(id,organization_id,workspace_id,employee_id,
    employee_version_id,user_id,is_default)
    values(${id}, ${organizationId}, ${workspaceId}, ${definition}, ${version}, ${personId}, false)`;
  await db`insert into allrice_employee_instances(id,organization_id,workspace_id,owner_id,assignment_id,
    kind,creation_version_id,profile)
    values(${id}, ${organizationId}, ${workspaceId}, ${personId}, ${id}, 'general', ${version}, ${db.json({ name })})`;
  return id;
}

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'MCP services in isolated PostgreSQL',
  () => {
    let fixture: Fixture;
    let db: Db;
    let mock: Awaited<ReturnType<typeof startMock>>;
    let user: RequestContext;
    let neighbor: RequestContext;
    let otherWorkspace: RequestContext;
    let otherCompany: RequestContext;
    let oauth: ReturnType<typeof createMcpServicesOAuth>;
    const tokenPath = 'POST /open-apis/authen/v2/oauth/token';
    const infoPath = 'GET /open-apis/authen/v1/user_info';
    const binding = { appId: 'cli_virtual', revision: 0 };

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      db = fixture.db;
      mock = await startMock();
      const external = randomUUID();
      await db`insert into allrice_organizations(id,slug,name) values
      (${org}, 'bplabs', 'Fixture Company'), (${external}, 'other', 'Other Fixture Company')`;
      user = await member(db, org);
      neighbor = await member(db, org, { context: user, person: false });
      otherWorkspace = await member(db, org, { context: user, person: true });
      otherCompany = await member(db, external);
      oauth = createMcpServicesOAuth({
        sql: db,
        fetchProvider: mock.fetchProvider,
        configuration: config,
      });
      mock.handlers.set(infoPath, (request) => {
        expect(request.headers.authorization).toBe('Bearer fixture-user-token');
        return {
          code: 0,
          data: { name: 'Fixture Author', tenant_name: 'Fixture Inc' },
        };
      });
    }, 90_000);

    afterAll(async () => {
      try {
        if (mock) {
          await mock.close();
          expect(mock.errors).toEqual([]);
        }
      } finally {
        if (fixture)
          expect(await fixture.close()).toMatchObject({
            schemaRemoved: true,
            databaseClosed: true,
            adminClosed: true,
            storageRemoved: true,
          });
      }
    }, 20_000);

    async function directory(ctx: RequestContext) {
      const directory = await readMcpServiceDirectory(ctx, db);
      return projectMcpServiceDirectory(
        directory,
        directory.probeFeishu ? await oauth.feishuBinding(ctx) : null,
      );
    }

    function callback(
      url: URL,
      code = 'fixture-code',
      ctx = user,
      service = oauth,
    ) {
      return service.complete(
        ctx,
        {
          appKey: 'feishu',
          state: url.searchParams.get('state')!,
          origin,
          code,
          cancelled: false,
        },
        signal(),
      );
    }

    async function feishuLink(ctx = user) {
      return new URL(
        (await oauth.connect(ctx, 'feishu', origin, signal())).authorizationUrl,
      );
    }

    it.each([
      { profile: 'onprem', flag: '1', apiKey: undefined },
      { profile: 'dev', flag: '0', apiKey: config.hosted.apiKey },
    ])(
      'blocks OAuth before provider I/O with installation profile $profile',
      async ({ profile, flag, apiKey }) => {
        vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', profile);
        vi.stubEnv(
          'ALLRICE_INSTALLATION_CAPABILITIES',
          'cloudMcp,composio,github',
        );
        vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', flag);
        vi.stubEnv('ALLRICE_COMPOSIO_API_KEY', apiKey);
        vi.stubEnv(
          'ALLRICE_COMPOSIO_ENTITY_SECRET',
          config.hosted.entitySecret,
        );
        vi.stubEnv(
          'ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB',
          config.hosted.apps.github,
        );
        vi.stubEnv('ALLRICE_FEISHU_APP_ID', config.feishu.appId);
        vi.stubEnv('ALLRICE_FEISHU_APP_SECRET', config.feishu.secret);
        vi.stubEnv('ALLRICE_MCP_CREDENTIALS_KEY', key);
        const before = mock.calls.length;
        try {
          const offline = createMcpServicesOAuth({
            sql: db,
            fetchProvider: mock.fetchProvider,
          });
          expect(await offline.feishuBinding(user)).toBeNull();
          for (const app of ['github', 'feishu'] as const) {
            await expect(
              offline.connect(user, app, origin, signal()),
            ).rejects.toMatchObject({
              code: 'MCP_PROVIDER_NOT_CONFIGURED',
            });
          }
          expect(mock.calls).toHaveLength(before);
          expect(
            await db`select app_key from allrice_user_mcp_oauth_attempts
            where workspace_id=${user.workspaceId} and person_id=${user.actor.id}`,
          ).toEqual([]);
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it('trims the Feishu fallback application credentials used by disclosure and Worker admission', () => {
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
      vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp,feishu');
      vi.stubEnv('ALLRICE_FEISHU_APP_ID', `  ${config.feishu.appId}  `);
      vi.stubEnv('ALLRICE_FEISHU_APP_SECRET', ` ${config.feishu.secret} `);
      try {
        expect(mcpServicesDeploymentConfiguration().feishu).toMatchObject({
          appId: config.feishu.appId,
          secret: config.feishu.secret,
        });
        vi.stubEnv('ALLRICE_FEISHU_APP_ID', '  ');
        vi.stubEnv('ALLRICE_FEISHU_APP_SECRET', '  ');
        expect(mcpServicesDeploymentConfiguration().feishu).toMatchObject({
          appId: undefined,
          secret: undefined,
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('hides Feishu for unconfigured companies and never falls back through a disabled or unreadable row', async () => {
      expect(
        (await directory(user)).services.map(({ appKey }) => appKey),
      ).toEqual(['feishu', ...hosted]);
      expect(
        (await directory(otherCompany)).services.map(({ appKey }) => appKey),
      ).toEqual(hosted);
      await expect(
        oauth.connect(otherCompany, 'feishu', origin, signal()),
      ).rejects.toMatchObject({
        code: 'MCP_PROVIDER_NOT_CONFIGURED',
      });
      await expect(
        readMcpServiceEmployees(otherCompany, 'feishu', null, db),
      ).rejects.toMatchObject({
        code: 'MCP_PROVIDER_NOT_CONFIGURED',
      });

      const companyId = otherCompany.organizationId;
      const encrypted = seal(
        'company-specific-secret',
        Buffer.from(key, 'hex'),
        organizationFeishuSecretAAD(companyId, 'cli_company', 1),
        true,
      );
      await db`insert into allrice_organization_oauth_apps(organization_id,provider,enabled,app_id,encrypted_app_secret)
      values(${companyId}, 'feishu', true, 'cli_company', ${db.json(encrypted)}),
        (${org}, 'feishu', false, 'cli_company', ${db.json(encrypted)})`;
      expect(await oauth.feishuBinding(otherCompany)).toEqual({
        appId: 'cli_company',
        revision: 1,
      });
      expect((await directory(otherCompany)).services).toHaveLength(5);
      const explicitRelay = createMcpServicesOAuth({
        sql: db,
        fetchProvider: mock.fetchProvider,
        configuration: {
          ...config,
          callbackOrigin: 'https://relay.example.test',
        },
      });
      const customOrigin = 'https://company.example.test';
      const customLink = await explicitRelay.connect(
        otherCompany,
        'feishu',
        customOrigin,
        signal(),
      );
      expect(
        new URL(customLink.authorizationUrl).searchParams.get('redirect_uri'),
      ).toBe(customOrigin + '/api/v1/mcp/oauth/feishu/callback');

      expect(await oauth.feishuBinding(user)).toBeNull();
      expect((await directory(user)).services).toHaveLength(4);
      await db`update allrice_organization_oauth_apps set enabled=true where organization_id=${org}`;
      expect(await oauth.feishuBinding(user)).toBeNull();
      await db`delete from allrice_organization_oauth_apps`;
      await db`update allrice_organizations set slug='renamed' where id=${org}`;
      await db`update allrice_organizations set slug='bplabs' where id=${companyId}`;
      expect(await oauth.feishuBinding(user)).toBeNull();
      expect(await oauth.feishuBinding(otherCompany)).toBeNull();
      await db`update allrice_organizations set slug='other' where id=${companyId}`;
      await db`update allrice_organizations set slug='bplabs' where id=${org}`;
      await db`update allrice_organizations set archived_at=clock_timestamp() where id=${companyId}`;
      await expect(
        readMcpServiceDirectory(otherCompany, db),
      ).rejects.toMatchObject({
        code: 'MCP_AUTHORIZATION_DENIED',
      });
      await db`update allrice_organizations set archived_at=null where id=${companyId}`;
    });

    it('keeps first attempts disconnected and uses only an applicable explicit callback origin', async () => {
      const httpsOrigin = 'https://portal.example.test';
      const link = await oauth.connect(user, 'feishu', httpsOrigin, signal());
      expect(
        new URL(link.authorizationUrl).searchParams.get('redirect_uri'),
      ).toBe(httpsOrigin + '/api/v1/mcp/oauth/feishu/callback');
      expect((await directory(user)).services[0]).toMatchObject({
        status: 'not_connected',
        connectionGeneration: 0,
      });
      expect(
        await readMcpServiceEmployees(user, 'feishu', binding, db),
      ).toMatchObject({ status: 'not_connected' });
      const configuredOrigin = 'https://relay.example.test';
      const configured = createMcpServicesOAuth({
        sql: db,
        fetchProvider: mock.fetchProvider,
        configuration: { ...config, callbackOrigin: configuredOrigin },
      });
      for (const entry of [origin, httpsOrigin]) {
        const result = await configured.connect(
          user,
          'feishu',
          entry,
          signal(),
        );
        expect(
          new URL(result.authorizationUrl).searchParams.get('redirect_uri'),
        ).toBe(
          (entry === origin ? origin : configuredOrigin) +
            '/api/v1/mcp/oauth/feishu/callback',
        );
      }
    });

    it('claims once across Worker instances, binds the original login, and preserves the live connection until publication', async () => {
      const link = await feishuLink();
      const state = link.searchParams.get('state')!;
      expect(link.searchParams.get('scope')?.split(' ')).toEqual([
        'offline_access',
        'wiki:wiki:readonly',
        'docx:document',
        'drive:drive:readonly',
        'bitable:app',
        'im:message',
        'im:message.send_as_user',
        'calendar:calendar',
      ]);
      const [attempt] = await db`select * from allrice_user_mcp_oauth_attempts
        where state_hash=${mcpOAuthStateHash(state)} and login_session_id=${user.sessionId}`;
      expect(attempt?.state_hash).toBe(mcpOAuthStateHash(state));
      expect(attempt?.encrypted_code_verifier).toEqual(
        expect.objectContaining({ iv: expect.any(String) }),
      );
      const alternateLogin = randomUUID();
      await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
      values(${alternateLogin},${user.actor.id},${'a'.repeat(64)},now()+interval '1 hour')`;
      for (const identity of [
        neighbor,
        otherWorkspace,
        { ...user, sessionId: alternateLogin },
      ]) {
        await expect(
          callback(link, 'fixture-code', identity),
        ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
      }
      const waiting = deferred<void>();
      const release = deferred<void>();
      mock.handlers.set(tokenPath, async (_request, body) => {
        expect(body).toMatchObject({
          grant_type: 'authorization_code',
          code: 'fixture-code',
          client_id: binding.appId,
          client_secret: 'fixture-secret',
        });
        expect(
          createHash('sha256')
            .update(String(body.code_verifier))
            .digest('base64url'),
        ).toBe(link.searchParams.get('code_challenge'));
        waiting.resolve();
        await release.promise;
        return { ...tokenBody, scope: 'offline_access' };
      });
      const otherWorker = createMcpServicesOAuth({
        sql: db,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      const sent = callback(link);
      try {
        await waiting.promise;
        await expect(
          callback(link, 'fixture-code', user, otherWorker),
        ).resolves.toBe('pending');
        expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(1);
      } finally {
        release.resolve();
        await expect(sent).resolves.toBe('completed');
      }
      await expect(
        callback(link, 'fixture-code', user, otherWorker),
      ).resolves.toBe('completed');
      expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(1);
      const { organizationId, workspaceId, personId } = mcpServiceScope(user);
      const [row] =
        await db`select status,connection_generation,credential_revision,encrypted_credentials
        from allrice_user_mcp_connections
        where organization_id=${organizationId} and workspace_id=${workspaceId}
          and person_id=${personId} and app_key='feishu'`;
      expect(row).toMatchObject({
        status: 'active',
        connection_generation: 1,
        credential_revision: 1,
      });
      expect(JSON.stringify(row?.encrypted_credentials)).not.toContain(
        tokenBody.refresh_token,
      );
      expect((await directory(user)).services[0]).toMatchObject({
        status: 'expired',
        externalAccountLabel: 'Fixture Author · Fixture Inc',
      });
      const employeeId = await employee(db, user, '员工等待飞书授权');
      await expect(
        readMcpServiceEmployees(user, 'feishu', binding, db),
      ).resolves.toMatchObject({
        status: 'expired',
        employees: expect.arrayContaining([
          expect.objectContaining({
            employeeInstanceId: employeeId,
            enabled: false,
          }),
        ]),
      });
      await expect(
        setMcpServiceEmployees(
          user,
          'feishu',
          { scope: 'all', enabled: true },
          binding,
          db,
        ),
      ).rejects.toMatchObject({
        code: 'MCP_CONNECTION_REQUIRED',
      });
      for (const ctx of [neighbor, otherWorkspace]) {
        expect((await directory(ctx)).services[0]).toMatchObject({
          status: 'not_connected',
          externalAccountLabel: null,
        });
      }
      const reauthorize = await feishuLink();
      expect((await directory(user)).services[0]?.status).toBe('expired');
      mock.handlers.set(tokenPath, () => tokenBody);
      let commits = 0;
      const lostCommitAck = new Proxy(db, {
        get(target, member, receiver) {
          if (member !== 'begin') return Reflect.get(target, member, receiver);
          return async (read: Parameters<typeof db.begin>[1]) => {
            const result = await target.begin(read);
            if (++commits === 2)
              throw new Error(
                'Fixture lost publication commit acknowledgement',
              );
            return result;
          };
        },
      });
      const interruptedWorker = createMcpServicesOAuth({
        sql: lostCommitAck,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      await expect(
        callback(reauthorize, 'fixture-code', user, interruptedWorker),
      ).resolves.toBe('completed');
      expect(commits).toBe(2);
      expect((await directory(user)).services[0]).toMatchObject({
        status: 'active',
        connectionGeneration: 2,
      });
      await expect(
        readMcpServiceEmployees(user, 'feishu', binding, db),
      ).resolves.toMatchObject({
        status: 'active',
        employees: expect.arrayContaining([
          expect.objectContaining({
            employeeInstanceId: employeeId,
            enabled: true,
          }),
        ]),
      });
      await db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${employeeId}`;
    });

    it('resumes its own committed claim before contacting the provider and preserves a cancellation receipt', async () => {
      const link = await feishuLink();
      let acknowledgements = 0;
      const lostClaimAck = new Proxy(db, {
        get(target, member, receiver) {
          if (member !== 'begin') return Reflect.get(target, member, receiver);
          return async (read: Parameters<typeof db.begin>[1]) => {
            const result = await target.begin(read);
            if (++acknowledgements === 1)
              throw new Error('Fixture lost claim acknowledgement');
            return result;
          };
        },
      });
      const interrupted = createMcpServicesOAuth({
        sql: lostClaimAck,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      const sends = mock.calls.filter((path) => path === tokenPath).length;
      mock.handlers.set(tokenPath, () => tokenBody);
      await expect(
        interrupted.complete(
          user,
          {
            appKey: 'feishu',
            state: link.searchParams.get('state')!,
            code: 'fixture-code',
            origin,
            cancelled: false,
            portalExpiresAt: Date.now() + 5_000,
          },
          signal(),
        ),
      ).resolves.toBe('completed');
      await expect(callback(link)).resolves.toBe('completed');
      expect(acknowledgements).toBe(2);
      expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(
        sends + 1,
      );

      const cancelled = await feishuLink();
      const input = {
        appKey: 'feishu' as const,
        state: cancelled.searchParams.get('state')!,
        origin,
        cancelled: true,
      };
      await expect(oauth.complete(user, input, signal())).resolves.toBe(
        'cancelled',
      );
      await expect(oauth.complete(user, input, signal())).resolves.toBe(
        'cancelled',
      );
      expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(
        sends + 1,
      );
    });

    it.each([false, true])(
      'retries pure SQL without replaying OAuth when publish retries exhaust=%s',
      async (exhaust) => {
        const scope = mcpServiceScope(user);
        const link = await feishuLink();
        const exchanged = deferred<void>();
        const publish = deferred<void>();
        let sends = 0;
        mock.handlers.set(tokenPath, async () => {
          sends++;
          exchanged.resolve();
          await publish.promise;
          return tokenBody;
        });
        const completed = callback(link);
        const outcome = exhaust
          ? expect(completed).rejects.toMatchObject({ code: '55P03' })
          : expect(completed).resolves.toBe('completed');
        await exchanged.promise;
        const held = deferred<void>(),
          unlock = deferred<void>();
        const holding = db.begin(async (tx) => {
          await tx`select person_id from allrice_user_mcp_connections
          where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
            and person_id=${scope.personId} and app_key='feishu' for update`;
          held.resolve();
          await unlock.promise;
        });
        const retryKey = `mcp-services.oauth-publish:55P03:${exhaust ? 'exhausted' : 'retrying'}`;
        const before = transactionRetryCounts()[retryKey] ?? 0;
        try {
          await held.promise;
          publish.resolve();
          await expect
            .poll(() => transactionRetryCounts()[retryKey] ?? 0, {
              interval: 10,
              timeout: 3000,
            })
            .toBeGreaterThan(before);
        } finally {
          unlock.resolve();
          publish.resolve();
          await holding;
          await outcome;
        }
        await expect(callback(link)).resolves.toBe(
          exhaust ? 'failed' : 'completed',
        );
        expect(sends).toBe(1);
      },
    );

    it('fences synchronous publication when the locked login expires after its protected read', async () => {
      const scope = mcpServiceScope(user);
      const leaseLogin = randomUUID();
      const browserToken = 'fixture-expiring-browser-session';
      await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
        values (${leaseLogin}, ${scope.personId}, ${createHash('sha256').update(browserToken).digest('hex')},
          clock_timestamp()+interval '900 milliseconds')`;
      const handedOff: string[] = [];
      await expect(
        publishMcpServicesReply(
          { ...user, sessionId: leaseLogin },
          browserToken,
          signal(),
          async (tx) => {
            await tx`select pg_sleep_until(expires_at+interval '20 milliseconds')
            from allrice_sessions where id=${leaseLogin}`;
            return '{"protected":"fixture only"}';
          },
          ({ body }) => handedOff.push(body),
          { sql: db },
        ),
      ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
      expect(handedOff).toEqual([]);
    });

    it('does not advance the generation when the signed portal window ends during OAuth verification', async () => {
      const owner = await member(db, org);
      const link = await feishuLink(owner);
      const portalExpiresAt = Date.now() + 600;
      const entered = deferred<void>();
      const release = deferred<void>();
      mock.handlers.set(tokenPath, () => {
        entered.resolve();
        return release.promise.then(() => tokenBody);
      });
      const finishing = expect(
        oauth.complete(
          owner,
          {
            appKey: 'feishu',
            state: link.searchParams.get('state')!,
            origin,
            code: 'fixture-code',
            cancelled: false,
            portalExpiresAt,
          },
          signal(),
        ),
      ).resolves.toBe('pending');
      try {
        await entered.promise;
        await db`select pg_sleep_until(to_timestamp(${portalExpiresAt / 1000}::float8)+interval '30 milliseconds')`;
      } finally {
        release.resolve();
        await finishing;
      }
      expect((await directory(owner)).services[0]).toMatchObject({
        status: 'not_connected',
        connectionGeneration: 0,
      });
      const sends = mock.calls.filter((path) => path === tokenPath).length;
      await expect(callback(link, 'fixture-code', owner)).resolves.toBe(
        'pending',
      );
      expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(
        sends,
      );
    });

    it.each([
      { cancelled: false, offset: 60_000 },
      { cancelled: true, offset: -60_000 },
    ])(
      'does not claim after a portal expires while waiting on the connection (cancelled=$cancelled, clock offset=$offset)',
      async ({ cancelled, offset }) => {
        const owner = await member(db, org);
        const scope = { ...mcpServiceScope(owner), appKey: 'feishu' as const };
        const link = await feishuLink(owner);
        const state = link.searchParams.get('state')!;
        const held = deferred<void>(),
          unlock = deferred<void>();
        const holding = db.begin(async (tx) => {
          await readMcpConnection(tx, scope, true);
          held.resolve();
          await unlock.promise;
        });
        const previousSends = mock.calls.length;
        let outcome: Promise<unknown> | undefined;
        const now = Date.now.bind(Date);
        const clock = vi
          .spyOn(Date, 'now')
          .mockImplementation(() => now() + offset);
        try {
          await held.promise;
          const portalExpiresAt = Date.now() + 200;
          outcome = expect(
            oauth.complete(
              owner,
              {
                appKey: 'feishu',
                origin,
                state,
                cancelled,
                code: 'fixture-code',
                portalExpiresAt,
              },
              signal(),
            ),
          ).rejects.toMatchObject({
            code: 'MCP_OAUTH_ATTEMPT_INVALID',
          });
          await db`select pg_sleep(0.23)`;
        } finally {
          unlock.resolve();
          try {
            await holding;
            await outcome;
          } finally {
            clock.mockRestore();
          }
        }
        const [attempt] =
          await db`select claim_id,terminal_status from allrice_user_mcp_oauth_attempts where state_hash=${mcpOAuthStateHash(state)}`;
        expect(attempt).toMatchObject({
          claim_id: null,
          terminal_status: null,
        });
        expect(mock.calls).toHaveLength(previousSends);
      },
    );

    it.each([
      { offset: -60_000, afterUpdate: false },
      { offset: 60_000, afterUpdate: true },
    ])(
      'fences the final connection CAS after the portal expires (clock offset=$offset, after UPDATE=$afterUpdate)',
      async ({ offset, afterUpdate }) => {
        const owner = await member(db, org);
        const scope = { ...mcpServiceScope(owner), appKey: 'feishu' as const };
        const link = await feishuLink(owner);
        let startedPublication = false;
        const probe = createReadPathProbe(db, {
          async afterStart(tx, index) {
            if (index !== 1) return;
            startedPublication = true;
            if (!afterUpdate) await tx`select pg_sleep(0.65)`;
          },
        });
        const candidate = createMcpServicesOAuth({
          sql: probe.db,
          configuration: config,
          fetchProvider: mock.fetchProvider,
        });
        mock.handlers.set(tokenPath, () => tokenBody);
        if (afterUpdate) {
          // The sequence records the actual UPDATE even when its transaction rolls back.
          await db`create sequence mcp_oauth_fixture_update_hits`;
          await db`create function mcp_oauth_fixture_delay_update() returns trigger
            language plpgsql as $$
            begin
              perform nextval('mcp_oauth_fixture_update_hits');
              perform pg_sleep(0.65);
              return new;
            end
            $$`;
          await db`create trigger mcp_oauth_fixture_delay_update
            after update on allrice_user_mcp_connections for each row
            when (new.connection_generation > old.connection_generation)
            execute function mcp_oauth_fixture_delay_update()`;
        }
        const now = Date.now.bind(Date);
        const clock = vi
          .spyOn(Date, 'now')
          .mockImplementation(() => now() + offset);
        try {
          await expect(
            candidate.complete(
              owner,
              {
                appKey: 'feishu',
                state: link.searchParams.get('state')!,
                origin,
                code: 'fixture-code',
                cancelled: false,
                portalExpiresAt: Date.now() + 600,
              },
              signal(),
            ),
          ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
          if (afterUpdate) {
            const [sequence] =
              await db`select is_called from mcp_oauth_fixture_update_hits`;
            expect(sequence!.is_called).toBe(true);
          }
        } finally {
          clock.mockRestore();
          if (afterUpdate) {
            await db`drop trigger mcp_oauth_fixture_delay_update on allrice_user_mcp_connections`;
            await db`drop function mcp_oauth_fixture_delay_update()`;
            await db`drop sequence mcp_oauth_fixture_update_hits`;
          }
        }
        expect(startedPublication).toBe(true);
        expect(await readMcpConnection(db, scope)).toMatchObject({
          connection_generation: 0,
          encrypted_credentials: null,
        });
      },
    );

    it('keeps a completed Hosted receipt and fences every cleanup request during a replay', async () => {
      const owner = await member(db, org);
      const appKey = 'gmail' as const;
      const scope = { ...mcpServiceScope(owner), appKey };
      const binding = { appId: 'ac_gmail', revision: 0 };
      const state = randomBytes(32).toString('base64url');
      const stateHash = mcpOAuthStateHash(state);
      const accountId = 'ca_fixture_active';
      const retired = 'ca_fixture_retired';
      const later = 'ca_fixture_later';
      await beginMcpOAuthAttempt(
        owner,
        {
          appKey,
          binding,
          stateHash,
          redirectOrigin: origin,
          callbackOrigin: origin,
          encryptedVerifier: null,
        },
        db,
      );
      await attachMcpHostedAccount(
        owner,
        appKey,
        stateHash,
        accountId,
        new Date(Date.now() + 60_000),
        db,
      );
      const claim = await claimMcpOAuthAttempt(
        owner,
        { appKey, binding, stateHash, origin, accountId, cancelled: false },
        db,
      );
      await publishMcpOAuthConnection(
        owner,
        appKey,
        binding,
        stateHash,
        claim.attempt!.claim_id!,
        { label: 'Fixture mailbox', accountId },
        db,
      );
      await db`update allrice_user_mcp_connections
        set composio_cleanup_account_ids=array[${retired},${later}]
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and person_id=${scope.personId} and app_key=${appKey}`;
      const held = deferred<void>(),
        unlock = deferred<void>();
      const holding = db.begin(async (tx) => {
        await readMcpConnection(tx, scope, true);
        held.resolve();
        await unlock.promise;
      });
      const started = deferred<void>();
      const probe = createReadPathProbe(db, {
        afterStart: () => started.resolve(),
      });
      const fetchProvider = vi
        .fn<typeof fetch>()
        .mockRejectedValue(Error('unexpected Hosted request'));
      const candidate = createMcpServicesOAuth({
        sql: probe.db,
        configuration: config,
        fetchProvider,
      });
      let finished: Promise<unknown> | undefined;
      try {
        await held.promise;
        finished = expect(
          candidate.complete(
            owner,
            {
              appKey,
              state,
              accountId,
              origin,
              cancelled: false,
              portalExpiresAt: Date.now() + 200,
            },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
        await Promise.race([started.promise, finished]);
        await db`select pg_sleep(0.23)`;
      } finally {
        unlock.resolve();
        await holding;
        await finished;
      }
      expect(fetchProvider).not.toHaveBeenCalled();
      const now = performance.now.bind(performance);
      let crossedDeadline = false;
      const mockClock = vi
        .spyOn(performance, 'now')
        .mockImplementation(() => now() + (crossedDeadline ? 10_000 : 0));
      const verifiedOwner = Response.json({
        id: retired,
        user_id:
          'ar_' +
          createHmac('sha256', config.hosted.entitySecret)
            .update(
              `${scope.organizationId}:${scope.workspaceId}:${scope.personId}`,
            )
            .digest('hex'),
        toolkit: { slug: appKey },
      });
      const parseOwner = verifiedOwner.json.bind(verifiedOwner);
      verifiedOwner.json = async () => {
        const body = await parseOwner();
        crossedDeadline = true;
        return body;
      };
      fetchProvider.mockResolvedValueOnce(verifiedOwner);
      try {
        await expect(
          candidate.complete(
            owner,
            {
              appKey,
              state,
              accountId,
              origin,
              cancelled: false,
              portalExpiresAt: Date.now() + 5_000,
            },
            signal(),
          ),
        ).resolves.toBe('completed');
      } finally {
        mockClock.mockRestore();
      }
      expect(fetchProvider).toHaveBeenCalledExactlyOnceWith(
        `https://backend.composio.dev/api/v3/connected_accounts/${retired}`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(
        await readMcpOAuthPublication(owner, appKey, stateHash, origin, db),
      ).toBe('completed');
      expect(await readMcpConnection(db, scope)).toMatchObject({
        connection_generation: 1,
        composio_cleanup_account_ids: [retired, later],
      });
    });

    it('fences the final connection CAS when the original database login expires after authorization', async () => {
      const owner = await member(db, org);
      const scope = { ...mcpServiceScope(owner), appKey: 'feishu' as const };
      const link = await feishuLink(owner);
      const verified = deferred<void>(),
        releaseProfile = deferred<void>();
      const running = deferred<number>();
      const probe = createReadPathProbe(db, {
        async afterStart(tx, index) {
          if (index !== 1) return;
          const [backend] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          running.resolve(backend!.pid);
        },
      });
      const candidate = createMcpServicesOAuth({
        sql: probe.db,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      const originalProfile = mock.handlers.get(infoPath)!;
      mock.handlers.set(tokenPath, () => tokenBody);
      mock.handlers.set(infoPath, async (...args) => {
        verified.resolve();
        await releaseProfile.promise;
        return originalProfile(...args);
      });
      const finishing = expect(
        callback(link, 'fixture-code', owner, candidate),
      ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
      await verified.promise;
      const held = deferred<number>(),
        unlock = deferred<void>();
      const holding = db.begin(async (tx) => {
        await readMcpConnection(tx, scope, true);
        const [backend] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        held.resolve(backend!.pid);
        await unlock.promise;
      });
      try {
        const blockingPid = await held.promise;
        const [login] = await db<{ expiresAt: Date }[]>`update allrice_sessions
          set expires_at=clock_timestamp()+interval '350 milliseconds' where id=${scope.loginSessionId}
          returning expires_at as "expiresAt"`;
        releaseProfile.resolve();
        const blockedPid = await running.promise;
        await expect
          .poll(
            async () => {
              const [entry] = await db<
                { blocked: boolean }[]
              >`select ${blockingPid}::int=any(pg_blocking_pids(${blockedPid}::int)) as blocked`;
              return entry!.blocked;
            },
            { interval: 10, timeout: 320 },
          )
          .toBe(true);
        await db`select pg_sleep_until(${login!.expiresAt}+interval '15 milliseconds')`;
      } finally {
        releaseProfile.resolve();
        unlock.resolve();
        await holding;
        await finishing;
        mock.handlers.set(infoPath, originalProfile);
      }
      expect(await readMcpConnection(db, scope)).toMatchObject({
        connection_generation: 0,
        encrypted_credentials: null,
      });
    });

    it('retains a pending receipt after a dispatched Feishu code outlives the attempt', async () => {
      const owner = await member(db, org);
      const link = await feishuLink(owner);
      const stateHash = mcpOAuthStateHash(link.searchParams.get('state')!);
      const [attempt] = await db<
        { expires: Date }[]
      >`update allrice_user_mcp_oauth_attempts
        set expires_at=clock_timestamp()+interval '600 milliseconds' where state_hash=${stateHash}
        returning expires_at as expires`;
      const entered = deferred<void>();
      let sends = 0;
      mock.handlers.set(tokenPath, async (_request, _body, response) => {
        sends++;
        entered.resolve();
        await once(response, 'close');
      });
      const finishing = expect(
        callback(link, 'fixture-code', owner),
      ).resolves.toBe('pending');
      await entered.promise;
      await db`select pg_sleep_until(${attempt!.expires}+interval '25 milliseconds')`;
      await finishing;
      expect(
        (await readMcpOAuthReturn('feishu', stateHash, db)).remaining_ms,
      ).toBeLessThan(0);
      await expect(
        readMcpOAuthPublication(owner, 'feishu', stateHash, origin, db),
      ).resolves.toBe('pending');
      await expect(callback(link, 'fixture-code', owner)).resolves.toBe(
        'pending',
      );
      const otherLogin = randomUUID();
      await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
        values(${otherLogin},${owner.actor.id},${createHash('sha256').update(otherLogin).digest('hex')},clock_timestamp()+interval '1 hour')`;
      await expect(
        callback(link, 'fixture-code', { ...owner, sessionId: otherLogin }),
      ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
      expect(sends).toBe(1);
    });

    it('records a definitive failure when the fixed token endpoint cannot be resolved', async () => {
      const owner = await member(db, org);
      const link = await feishuLink(owner);
      const unreachable = createMcpServicesOAuth({
        sql: db,
        configuration: config,
        fetchProvider: async () => {
          throw new TypeError('Fixture fetch failed', {
            cause: Object.assign(new Error('Fixture DNS failure'), {
              code: 'ENOTFOUND',
            }),
          });
        },
      });
      await expect(
        callback(link, 'fixture-code', owner, unreachable),
      ).rejects.toMatchObject({ code: 'MCP_PROVIDER_UNAVAILABLE' });
      await expect(callback(link, 'fixture-code', owner)).resolves.toBe(
        'failed',
      );
    });

    it.each([
      { httpStatus: 400, ledgerUnavailable: false },
      { httpStatus: 200, ledgerUnavailable: false },
      { httpStatus: 400, ledgerUnavailable: true },
    ])(
      'preserves a definite token rejection (HTTP $httpStatus, ledger unavailable=$ledgerUnavailable)',
      async ({ httpStatus, ledgerUnavailable }) => {
        const owner = await member(db, org);
        const link = await feishuLink(owner);
        let exchanges = 0,
          transactions = 0;
        mock.handlers.set(tokenPath, (_request, _body, response) => {
          exchanges++;
          response
            .writeHead(httpStatus, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 20003 }));
        });
        const unreliable = new Proxy(db, {
          get(target, member, receiver) {
            if (member !== 'begin')
              return Reflect.get(target, member, receiver);
            return (read: Parameters<typeof db.begin>[1]) => {
              if (++transactions === 2)
                throw new Error('Fixture settlement database unavailable');
              return target.begin(read);
            };
          },
        });
        const service = ledgerUnavailable
          ? createMcpServicesOAuth({
              sql: unreliable,
              configuration: config,
              fetchProvider: mock.fetchProvider,
            })
          : oauth;
        await expect(
          callback(link, 'fixture-code', owner, service),
        ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
        await expect(callback(link, 'fixture-code', owner)).resolves.toBe(
          ledgerUnavailable ? 'pending' : 'failed',
        );
        expect(exchanges).toBe(1);
      },
    );

    it('expires a published receipt while retaining the live connection', async () => {
      const owner = await member(db, org);
      mock.handlers.set(tokenPath, () => tokenBody);
      const link = await feishuLink(owner);
      const stateHash = mcpOAuthStateHash(link.searchParams.get('state')!);
      await expect(callback(link, 'fixture-code', owner)).resolves.toBe(
        'completed',
      );
      await db`update allrice_user_mcp_oauth_attempts set created_at=clock_timestamp()-interval '3 seconds',
        expires_at=clock_timestamp()-interval '1 second' where state_hash=${stateHash}`;
      await expect(
        readMcpOAuthReturn('feishu', stateHash, db),
      ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
      await expect(
        readMcpOAuthPublication(owner, 'feishu', stateHash, origin, db),
      ).resolves.toBeNull();
      await expect(callback(link, 'fixture-code', owner)).rejects.toMatchObject(
        { code: 'MCP_OAUTH_ATTEMPT_INVALID' },
      );
      expect((await directory(owner)).services[0]).toMatchObject({
        status: 'active',
        connectionGeneration: 1,
      });
    });

    it('guards the original portal deadline and the writable role at handoff', async () => {
      const recipient = await member(db, org);
      const scope = mcpServiceScope(recipient);
      const sent: string[] = [];
      const capture = ({ body }: { body: string }) => sent.push(body);
      const protectedBody = async () => '{"protected":"fixture only"}';
      await expect(
        publishMcpServicesReply(
          recipient,
          scope.personId,
          signal(),
          async (tx) => {
            await tx`select pg_sleep(0.65)`;
            return protectedBody();
          },
          capture,
          { sql: db, portalExpiresAt: Date.now() + 550 },
        ),
      ).rejects.toMatchObject({
        code: 'MCP_AUTHENTICATION_REQUIRED',
      });
      await db`update allrice_memberships set role='viewer'
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and user_id=${scope.personId}`;
      await expect(
        publishMcpServicesReply(
          recipient,
          scope.personId,
          signal(),
          protectedBody,
          capture,
          { sql: db, requireWritableMembership: true },
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(sent).toEqual([]);
      // The portal deadline uses the Web process clock. Keep the PG clock real.
      const now = Date.now.bind(Date);
      const clock = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => now() - 60_000);
      try {
        await publishMcpServicesReply(
          recipient,
          scope.personId,
          signal(),
          protectedBody,
          capture,
          { sql: db, portalExpiresAt: Date.now() + 10_000 },
        );
        expect(sent).toEqual(['{"protected":"fixture only"}']);
      } finally {
        clock.mockRestore();
      }
    });

    it('delivers only the most recent link under the locked login', async () => {
      const owner = await member(db, org);
      const original = await oauth.connect(owner, 'feishu', origin, signal());
      const current = await oauth.connect(owner, 'feishu', origin, signal());
      const sent: string[] = [];
      const publish = (attemptStateHash: string) =>
        publishMcpServicesReply(
          owner,
          owner.actor.id,
          signal(),
          async (tx) => {
            await requireMcpOAuthLinkForPublication(
              tx,
              owner,
              'feishu',
              attemptStateHash,
              origin,
            );
            return 'fixture-link';
          },
          ({ body }) => sent.push(body),
          { sql: db, requireWritableMembership: true },
        );
      await expect(publish(original.attemptStateHash)).rejects.toMatchObject({
        code: 'MCP_CONNECTION_CHANGED',
      });
      expect(sent).toEqual([]);
      await publish(current.attemptStateHash);
      expect(sent).toEqual(['fixture-link']);
      await db`insert into allrice_organization_oauth_apps(organization_id,provider,enabled)
        values(${org},'feishu',false)`;
      try {
        await expect(publish(current.attemptStateHash)).rejects.toMatchObject({
          code: 'MCP_PROVIDER_NOT_CONFIGURED',
        });
        expect(sent).toEqual(['fixture-link']);
      } finally {
        await db`delete from allrice_organization_oauth_apps where organization_id=${org} and provider='feishu'`;
      }
    });

    it('counts fixed SQL and one physical connection at 0, 1, 8 and 50 employees and enforces the composite FK', async () => {
      const { db: monitored, statements } = await mcpServiceQueryProbe(db);
      // Exclude postgres.js' one-time type catalogue lookup from business SQL.
      await monitored`select 1`;
      async function measured<T>(operation: () => Promise<T>) {
        statements.length = 0;
        const start = performance.now();
        const result = await operation();
        expect(
          new Set(statements.map(({ connection }) => connection)).size,
        ).toBe(1);
        return {
          result,
          sql: statements.length,
          elapsedMs: Math.round(performance.now() - start),
        };
      }
      const ids: string[] = [];
      const counts = [];
      let matrixStatement: (typeof statements)[number] | undefined;
      let runtimeStatement: (typeof statements)[number] | undefined;
      try {
        for (const size of [0, 1, 8, 50]) {
          for (let index = ids.length; index < size; index++)
            ids.push(await employee(db, user, `Employee ${index}`));
          const directory = await measured(() =>
            readMcpServiceDirectory(user, monitored),
          );
          const directoryQuery = statements[0]?.sql;
          const runtime = await measured(() =>
            readMcpRuntimeConnections(
              monitored,
              {
                ...mcpServiceScope(user),
                employeeInstanceId: ids[0] ?? randomUUID(),
              },
              ['feishu', 'notion', 'github', 'linear', 'gmail'],
            ),
          );
          expect(runtime.sql).toBe(1);
          expect(
            runtime.result.some(
              ({ connection }) => connection.app_key === 'feishu',
            ),
          ).toBe(size > 0);
          if (size === 50) runtimeStatement = statements[0];
          console.info('[mcp-services] runtime catalogue query budget', {
            employees: size,
            sql: runtime.sql,
            elapsedMs: runtime.elapsedMs,
          });
          const read = await measured(() =>
            readMcpServiceEmployees(user, 'feishu', binding, monitored),
          );
          const readQueries = [directoryQuery, statements[0]?.sql].join('\n');
          expect(readQueries).not.toMatch(
            /\bfor\s+(?:share|update|no\s+key\s+update|key\s+share)\b/i,
          );
          expect(read.result.employees).toHaveLength(size);
          if (size === 50) matrixStatement = statements[0];
          const finalDirectory = await measured(() =>
            monitored.begin((tx) =>
              readMcpServiceDirectoryForPublication(user, tx),
            ),
          );
          expect(statements.some(({ sql }) => /for share/i.test(sql))).toBe(
            true,
          );
          const finalMatrix = await measured(() =>
            monitored.begin((tx) =>
              readMcpServiceEmployeesForPublication(
                user,
                'feishu',
                binding,
                tx,
              ),
            ),
          );
          expect(
            statements.some(({ sql }) => /for share of i/i.test(sql)),
          ).toBe(true);
          expect(finalMatrix.result).toEqual(read.result);
          expect(finalDirectory.sql).toBeLessThanOrEqual(5);
          expect(finalMatrix.sql).toBeLessThanOrEqual(6);
          const disable = await measured(() =>
            setMcpServiceEmployees(
              user,
              'feishu',
              { scope: 'all', enabled: false },
              binding,
              monitored,
            ),
          );
          expect(
            disable.result.employees.every(({ enabled }) => !enabled),
          ).toBe(true);
          expect(
            (await readMcpServiceEmployees(user, 'feishu', binding, db))
              .employees,
          ).toEqual(disable.result.employees);
          const enable = await measured(() =>
            setMcpServiceEmployees(
              user,
              'feishu',
              { scope: 'all', enabled: true },
              binding,
              monitored,
            ),
          );
          expect(enable.result.employees.every(({ enabled }) => enabled)).toBe(
            true,
          );
          counts.push({
            size,
            directory: directory.sql,
            read: read.sql,
            finalDirectory: finalDirectory.sql,
            finalMatrix: finalMatrix.sql,
            disable: disable.sql,
            enable: enable.sql,
            ms: [
              directory.elapsedMs,
              read.elapsedMs,
              disable.elapsedMs,
              enable.elapsedMs,
            ],
          });
        }
        expect(
          counts.map(({ directory, read, disable, enable }) => [
            directory,
            read,
            disable,
            enable,
          ]),
        ).toEqual(Array.from({ length: 4 }, () => [1, 1, 14, 14]));
        expect(new Set(counts.map((entry) => entry.finalDirectory)).size).toBe(
          1,
        );
        expect(new Set(counts.map((entry) => entry.finalMatrix)).size).toBe(1);
        console.info(
          '[mcp-services] PostgreSQL directory/matrix/disable/enable',
          counts,
        );
        const id = ids[0]!;
        await setMcpServiceEmployees(
          user,
          'feishu',
          {
            scope: 'selected',
            employeeInstanceIds: [id],
            enabled: false,
          },
          binding,
          db,
        );
        await setMcpServiceEmployees(
          user,
          'feishu',
          { scope: 'all', enabled: false },
          binding,
          db,
        );
        const newcomer = await employee(db, user, 'New hire');
        const matrix = await readMcpServiceEmployees(
          user,
          'feishu',
          binding,
          db,
        );
        expect(
          matrix.employees
            .filter(({ enabled }) => enabled)
            .map(({ employeeInstanceId }) => employeeInstanceId),
        ).toEqual([newcomer]);
        const foreign = [
          await employee(db, neighbor, 'Other person'),
          await employee(db, otherWorkspace, 'Other workspace'),
        ];
        for (const employeeId of foreign) {
          await expect(
            setMcpServiceEmployees(
              user,
              'feishu',
              {
                scope: 'selected',
                employeeInstanceIds: [newcomer, employeeId],
                enabled: false,
              },
              binding,
              db,
            ),
          ).rejects.toMatchObject({ code: 'MCP_EMPLOYEE_NOT_FOUND' });
          await expect(db`insert into allrice_user_mcp_employee_exclusions
          (organization_id,workspace_id,person_id,app_key,employee_instance_id) values
          (${org}, ${user.workspaceId}, ${user.actor.id}, 'feishu', ${employeeId})`).rejects.toMatchObject(
            { code: '23503' },
          );
        }
        expect(
          (await readMcpServiceEmployees(user, 'feishu', binding, db))
            .employees,
        ).toEqual(matrix.employees);
        await db`analyze allrice_user_mcp_employee_exclusions`;
        const plan = await db`explain (analyze, buffers)
        select employee_instance_id from allrice_user_mcp_employee_exclusions
        where organization_id=${org} and workspace_id=${user.workspaceId} and person_id=${user.actor.id} and app_key='feishu'
        order by employee_instance_id`;
        console.info(
          '[mcp-services] 50 exclusions, ANALYZE, scoped ordered read',
          plan,
        );
        expect(matrixStatement?.sql).toContain(
          'allrice_user_mcp_employee_exclusions',
        );
        await db`analyze allrice_employee_instances`;
        await db`analyze allrice_employee_assignments`;
        const runtimePlan = await monitored.unsafe<{ 'QUERY PLAN': string }[]>(
          'explain (analyze, buffers) ' + runtimeStatement!.sql,
          runtimeStatement!.parameters,
        );
        console.info(
          '[mcp-services] runtime catalogue, same analysed employee and exclusion sample',
          runtimePlan,
        );
        const productionMatrix = matrixStatement!;
        const matrixPlan = await monitored.unsafe<{ 'QUERY PLAN': string }[]>(
          'explain (analyze, buffers) ' + productionMatrix.sql,
          productionMatrix.parameters,
        );
        console.info(
          '[mcp-services] production matrix, 51 employees and 50 exclusions, ANALYZE',
          matrixPlan,
        );
      } finally {
        await monitored.end({ timeout: 2 });
      }
    }, 30_000);

    it('rejects an already exchanged callback that reaches publication after disconnect', async () => {
      const link = await feishuLink();
      const held = deferred<void>();
      const release = deferred<void>();
      mock.handlers.set(tokenPath, async () => {
        held.resolve();
        await release.promise;
        return tokenBody;
      });
      const completing = callback(link);
      const failed = expect(completing).rejects.toMatchObject({
        code: 'MCP_CONNECTION_CHANGED',
      });
      try {
        await held.promise;
        const generation = (await directory(user)).services[0]!
          .connectionGeneration;
        await expect(
          oauth.disconnect(user, 'feishu', generation, signal()),
        ).resolves.toEqual({
          status: 'revoked',
          connectionGeneration: generation + 1,
          remoteCleanup: 'not_applicable',
        });
        expect((await directory(user)).services[0]).toMatchObject({
          status: 'revoked',
          externalAccountLabel: null,
        });
      } finally {
        release.resolve();
        await failed;
      }
      await expect(callback(link)).rejects.toMatchObject({
        code: 'MCP_OAUTH_ATTEMPT_INVALID',
      });
      mock.handlers.set(tokenPath, () => tokenBody);
      await callback(await feishuLink());
      expect((await directory(user)).services[0]?.status).toBe('active');
    });

    async function ageAccess(refreshToken: string, refreshLifetime = 600_000) {
      const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
      const row = (await readMcpConnection(db, scope))!;
      const envelope = encryptFeishuCredentials(
        {
          accessToken: 'expired-fixture',
          refreshToken,
          accessExpiresAt: Date.now() - 1000,
          refreshExpiresAt: Date.now() + refreshLifetime,
          scope: tokenBody.scope,
        },
        Buffer.from(key, 'hex'),
        scope,
        {
          generation: row.connection_generation,
          credentialRevision: row.credential_revision,
          binding,
        },
      );
      await db`update allrice_user_mcp_connections set encrypted_credentials=${db.json(envelope)}
        where organization_id=${org} and workspace_id=${scope.workspaceId}
          and person_id=${scope.personId} and app_key='feishu'`;
    }

    it('refreshes one time across Workers, then fences a refresh whose response was lost', async () => {
      const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
      await ageAccess('single-use');
      const entered = deferred<void>();
      const release = deferred<void>();
      let sends = 0;
      mock.handlers.set(tokenPath, async (_request, body) => {
        expect(body).toMatchObject({
          grant_type: 'refresh_token',
          refresh_token: 'single-use',
        });
        sends++;
        entered.resolve();
        await release.promise;
        return {
          ...tokenBody,
          scope: 'offline_access',
          access_token: 'new-access',
          refresh_token: 'next-refresh',
        };
      });
      const { db: otherDatabase } = await mcpServiceQueryProbe(db);
      const otherWorker = createMcpServicesOAuth({
        sql: otherDatabase,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      const refreshing = oauth.refreshFeishu(user, signal());
      try {
        await entered.promise;
        const shared = oauth.refreshFeishu(user, signal());
        try {
          await expect(
            otherWorker.refreshFeishu(user, signal()),
          ).rejects.toMatchObject({ code: 'MCP_REFRESH_IN_PROGRESS' });
          expect(sends).toBe(1);
        } finally {
          release.resolve();
          for (const waiting of [refreshing, shared])
            await expect(waiting).resolves.toMatchObject({
              accessToken: 'new-access',
              refreshToken: 'next-refresh',
            });
        }
        await expect(
          otherWorker.refreshFeishu(user, signal()),
        ).resolves.toMatchObject({ accessToken: 'new-access' });
        await expect(readMcpConnection(db, scope)).resolves.toMatchObject({
          feishu_tool_grants: [],
        });
        expect((await directory(user)).services[0]?.status).toBe('expired');
      } finally {
        release.resolve();
        await otherDatabase.end({ timeout: 2 });
      }
      await ageAccess('next-refresh');
      mock.handlers.set(tokenPath, (_request, body, response) => {
        expect(body.refresh_token).toBe('next-refresh');
        sends++;
        response.destroy();
      });
      await expect(oauth.refreshFeishu(user, signal())).rejects.toMatchObject({
        code: 'MCP_REAUTHORIZATION_REQUIRED',
      });
      expect(await readMcpConnection(db, scope)).toMatchObject({
        status: 'expired',
        refresh_unconfirmed: true,
      });
      await expect(oauth.refreshFeishu(user, signal())).rejects.toMatchObject({
        code: 'MCP_REAUTHORIZATION_REQUIRED',
      });
      expect(sends).toBe(2);
      mock.handlers.set(tokenPath, () => tokenBody);
      await callback(await feishuLink());
      await ageAccess('already-expired', -1000);
      const requests = mock.calls.length;
      await expect(oauth.refreshFeishu(user, signal())).rejects.toMatchObject({
        code: 'MCP_REAUTHORIZATION_REQUIRED',
      });
      expect(mock.calls).toHaveLength(requests);
      expect(await readMcpConnection(db, scope)).toMatchObject({
        status: 'expired',
        refresh_unconfirmed: false,
      });
    });

    it('persists a rotated token after caller cancellation and a real transient PG lock conflict', async () => {
      mock.handlers.set(tokenPath, () => tokenBody);
      await callback(await feishuLink());
      await ageAccess('abort-fixture-refresh');
      const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
      const old = (await readMcpConnection(db, scope))!;
      const refreshEntered = deferred<void>();
      const providerResult = deferred<void>();
      let sends = 0;
      mock.handlers.set(tokenPath, async (_request, body) => {
        expect(body.refresh_token).toBe('abort-fixture-refresh');
        sends++;
        refreshEntered.resolve();
        await providerResult.promise;
        return { ...tokenBody, refresh_token: 'durable-rotated-refresh' };
      });
      const refreshLogin = randomUUID();
      await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
        values (${refreshLogin}, ${user.actor.id}, ${createHash('sha256').update(refreshLogin).digest('hex')},
          clock_timestamp()+interval '5 minutes')`;
      const caller = new AbortController();
      const refreshing = oauth.refreshFeishu(
        { ...user, sessionId: refreshLogin },
        caller.signal,
      );
      const stopped = expect(refreshing).rejects.toMatchObject({
        name: 'AbortError',
      });
      await refreshEntered.promise;
      caller.abort();
      await stopped;
      await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${refreshLogin}`;

      const lockHeld = deferred<void>();
      const unlock = deferred<void>();
      const holding = db.begin(async (tx) => {
        await tx`select person_id from allrice_user_mcp_connections
          where organization_id=${org} and workspace_id=${scope.workspaceId}
            and person_id=${scope.personId} and app_key='feishu' for update`;
        lockHeld.resolve();
        await unlock.promise;
      });
      const retryKey = 'mcp-services.feishu-refresh-settle:55P03:retrying';
      const retries = transactionRetryCounts()[retryKey] ?? 0;
      try {
        await lockHeld.promise;
        providerResult.resolve();
        await expect
          .poll(() => transactionRetryCounts()[retryKey] ?? 0, {
            timeout: 3000,
            interval: 10,
          })
          .toBeGreaterThan(retries);
      } finally {
        providerResult.resolve();
        unlock.resolve();
        await holding;
      }
      await expect
        .poll(
          async () => (await readMcpConnection(db, scope))?.credential_revision,
        )
        .toBe(old.credential_revision + 1);
      const refreshed = (await readMcpConnection(db, scope))!;
      expect(refreshed.refresh_unconfirmed).toBe(false);
      expect(() =>
        decryptFeishuCredentials(
          old.encrypted_credentials,
          Buffer.from(key, 'hex'),
          scope,
          {
            generation: refreshed.connection_generation,
            credentialRevision: refreshed.credential_revision,
            binding,
          },
        ),
      ).toThrow();
      await expect(oauth.refreshFeishu(user, signal())).resolves.toMatchObject({
        refreshToken: 'durable-rotated-refresh',
      });
      expect(sends).toBe(1);
    });

    it.each(['disconnect', 'reauthorize'] as const)(
      'fences a refresh response delivered after %s',
      async (mutation) => {
        mock.handlers.set(tokenPath, () => tokenBody);
        await callback(await feishuLink());
        await ageAccess('stale-refresh');
        const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
        const prior = (await readMcpConnection(db, scope))!;
        const refreshEntered = deferred<void>();
        const providerResult = deferred<void>();
        mock.handlers.set(tokenPath, async (_request, body) => {
          if (body.grant_type === 'authorization_code')
            return { ...tokenBody, refresh_token: 'new-authorization-refresh' };
          expect(body.refresh_token).toBe('stale-refresh');
          refreshEntered.resolve();
          await providerResult.promise;
          return { ...tokenBody, refresh_token: 'late-refresh-ignored' };
        });
        const stale = expect(
          oauth.refreshFeishu(user, signal()),
        ).rejects.toMatchObject({ code: 'MCP_CONNECTION_CHANGED' });
        try {
          await refreshEntered.promise;
          if (mutation === 'disconnect') {
            await oauth.disconnect(
              user,
              'feishu',
              prior.connection_generation,
              signal(),
            );
          } else {
            await callback(await feishuLink());
          }
        } finally {
          providerResult.resolve();
          await stale;
        }
        const current = await readMcpConnection(db, scope);
        expect(current).toMatchObject({
          connection_generation: prior.connection_generation + 1,
          status: mutation === 'disconnect' ? 'revoked' : 'active',
          refresh_unconfirmed: false,
        });
        if (mutation === 'disconnect') {
          expect(current?.encrypted_credentials).toBeNull();
        } else {
          await expect(
            oauth.refreshFeishu(user, signal()),
          ).resolves.toMatchObject({
            refreshToken: 'new-authorization-refresh',
          });
        }
      },
    );

    it('serializes employee opt-out and disconnect under the same connection lock', async () => {
      mock.handlers.set(tokenPath, () => tokenBody);
      await callback(await feishuLink());
      const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
      const connection = (await readMcpConnection(db, scope))!;
      const generation = connection.connection_generation;
      expect(connection.feishu_tool_grants.length).toBeGreaterThan(0);
      const optedOut = await employee(db, user, 'Concurrent employee');
      const writeReady = deferred<number>();
      const finishWrite = deferred<void>();
      const disconnectPid = deferred<number>();
      const setter = createReadPathProbe(db, {
        async beforeCommit(tx) {
          const [row] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          writeReady.resolve(row!.pid);
          await finishWrite.promise;
        },
      });
      const disconnecting = createReadPathProbe(db, {
        async afterStart(tx) {
          const [row] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          disconnectPid.resolve(row!.pid);
        },
      });
      const changed = setMcpServiceEmployees(
        user,
        'feishu',
        {
          scope: 'selected',
          employeeInstanceIds: [optedOut],
          enabled: false,
        },
        binding,
        setter.db,
      );
      const writerPid = await writeReady.promise;
      const revoke = revokeMcpConnection(
        user,
        'feishu',
        generation,
        disconnecting.db,
      );
      const observed = expect(revoke).resolves.toMatchObject({
        generation: generation + 1,
      });
      try {
        const waitingPid = await disconnectPid.promise;
        expect(waitingPid).not.toBe(writerPid);
        await expect
          .poll(
            async () => {
              const [row] = await db<{ waiting: boolean }[]>`
            select ${writerPid}::int=any(pg_blocking_pids(${waitingPid}::int)) as waiting`;
              return row?.waiting;
            },
            { timeout: 450, interval: 5 },
          )
          .toBe(true);
      } finally {
        finishWrite.resolve();
        await expect(changed).resolves.toMatchObject({ status: 'active' });
        await observed;
      }
      await expect(readMcpConnection(db, scope)).resolves.toMatchObject({
        status: 'revoked',
        feishu_tool_grants: [],
      });
      await expect(
        setMcpServiceEmployees(
          user,
          'feishu',
          {
            scope: 'selected',
            employeeInstanceIds: [optedOut],
            enabled: true,
          },
          binding,
          db,
        ),
      ).rejects.toMatchObject({ code: 'MCP_CONNECTION_REQUIRED' });
      await callback(await feishuLink());
      expect(
        (
          await readMcpServiceEmployees(user, 'feishu', binding, db)
        ).employees.find(
          ({ employeeInstanceId }) => employeeInstanceId === optedOut,
        ),
      ).toMatchObject({ enabled: false });
    });

    it('does not issue the hosted profile request after the signed portal expires during account lookup', async () => {
      const owner = await member(db, org);
      const appKey = 'gmail' as const;
      const accountId = 'ca_fixture_portal_expiration';
      const scope = { ...mcpServiceScope(owner), appKey };
      const userId =
        'ar_' +
        createHmac('sha256', config.hosted.entitySecret)
          .update(
            `${scope.organizationId}:${scope.workspaceId}:${scope.personId}`,
          )
          .digest('hex');
      let callbackState = '';
      const entered = deferred<void>();
      const release = deferred<void>();
      mock.handlers.set(
        'POST /api/v3/connected_accounts/link',
        (_request, body) => {
          callbackState = new URL(String(body.callback_url)).searchParams.get(
            'state',
          )!;
          return {
            connected_account_id: accountId,
            redirect_url: `https://connect.composio.dev/${accountId}`,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          };
        },
      );
      let calls = 0;
      mock.handlers.set(
        `GET /api/v3/connected_accounts/${accountId}`,
        async () => {
          if (++calls === 1) {
            entered.resolve();
            await release.promise;
          }
          return {
            id: accountId,
            user_id: userId,
            toolkit: { slug: 'gmail' },
            auth_config: { id: 'ac_gmail', is_disabled: false },
            status: 'ACTIVE',
            is_disabled: false,
            state: null,
          };
        },
      );
      mock.handlers.set(
        `DELETE /api/v3/connected_accounts/${accountId}`,
        () => ({ success: true }),
      );
      await oauth.connect(owner, appKey, origin, signal());
      const portalExpiresAt = Date.now() + 600;
      const finishing = expect(
        oauth.complete(
          owner,
          {
            appKey,
            origin,
            state: callbackState,
            accountId,
            cancelled: false,
            portalExpiresAt,
          },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' });
      const proxyPath = 'POST /api/v3/tools/execute/proxy';
      const proxyCalls = mock.calls.filter((path) => path === proxyPath).length;
      try {
        await entered.promise;
        await db`select pg_sleep_until(to_timestamp(${portalExpiresAt / 1000}::float8)+interval '30 milliseconds')`;
      } finally {
        release.resolve();
        await finishing;
      }
      expect(mock.calls.filter((path) => path === proxyPath)).toHaveLength(
        proxyCalls,
      );
      expect(await readMcpConnection(db, scope)).toMatchObject({
        connection_generation: 0,
      });
    });

    it.each(['disconnect', 'logout', 'demotion'] as const)(
      'retires a hosted authorization while verification is in flight during %s',
      async (interruption) => {
        const appKey = 'github' as const;
        const original = await member(db, org);
        const attemptLogin = randomUUID();
        await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
        values(${attemptLogin},${original.actor.id},${createHash('sha256').update(attemptLogin).digest('hex')},clock_timestamp()+interval '1 hour')`;
        const initiating = { ...original, sessionId: attemptLogin };
        const scope = { ...mcpServiceScope(initiating), appKey };
        const userId =
          'ar_' +
          createHmac('sha256', config.hosted.entitySecret)
            .update(
              `${scope.organizationId}:${scope.workspaceId}:${scope.personId}`,
            )
            .digest('hex');
        const linkPath = 'POST /api/v3/connected_accounts/link';
        const entered = deferred<void>(),
          verified = deferred<void>();
        let accountId: string,
          state: string,
          cleanupUnavailable = true;
        let holdVerification = false;
        mock.handlers.set(linkPath, (_request, body) => {
          expect(body.user_id).toBe(userId);
          accountId = 'ca_' + randomUUID().replaceAll('-', '');
          state = new URL(String(body.callback_url)).searchParams.get('state')!;
          const id = accountId;
          mock.handlers.set(
            `GET /api/v3/connected_accounts/${id}`,
            async () => {
              if (holdVerification) {
                holdVerification = false;
                entered.resolve();
                await verified.promise;
              }
              return {
                id,
                user_id: userId,
                auth_config: { id: 'ac_github', is_disabled: false },
                status: 'ACTIVE',
                toolkit: { slug: 'github' },
                is_disabled: false,
                state: { val: { displayName: 'Fixture hosted account' } },
              };
            },
          );
          mock.handlers.set(
            `DELETE /api/v3/connected_accounts/${id}`,
            (_request, _body, response) => {
              if (cleanupUnavailable) response.writeHead(502).end();
              return { success: true };
            },
          );
          return {
            connected_account_id: id,
            redirect_url: `https://connect.composio.dev/${id}`,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          };
        });
        await oauth.connect(initiating, appKey, origin, signal());
        const complete = () =>
          oauth.complete(
            initiating,
            { appKey, origin, cancelled: false, accountId, state },
            signal(),
          );
        await expect(complete()).resolves.toBe('completed');
        const liveId = accountId!;
        await oauth.connect(initiating, appKey, origin, signal());
        const retiredId = accountId!;
        holdVerification = true;
        const rejected = expect(complete()).rejects.toMatchObject({
          code:
            interruption === 'disconnect'
              ? 'MCP_CONNECTION_CHANGED'
              : 'MCP_AUTHORIZATION_DENIED',
        });
        try {
          await entered.promise;
          if (interruption === 'disconnect') {
            await expect(
              oauth.disconnect(original, appKey, 1, signal()),
            ).resolves.toMatchObject({
              connectionGeneration: 2,
              remoteCleanup: 'pending',
            });
          } else if (interruption === 'logout') {
            await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${attemptLogin}`;
          } else {
            await db`update allrice_memberships set role='viewer'
              where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
                and user_id=${scope.personId}`;
          }
        } finally {
          verified.resolve();
          await rejected;
        }
        expect(await readMcpConnection(db, scope)).toMatchObject({
          status: interruption === 'disconnect' ? 'revoked' : 'active',
          composio_connected_account_id:
            interruption === 'disconnect' ? null : liveId,
          composio_cleanup_account_ids:
            interruption === 'disconnect' ? [retiredId, liveId] : [],
        });
        expect(await readMcpHostedCleanup(db, scope)).toEqual(
          interruption === 'disconnect' ? [retiredId, liveId] : [retiredId],
        );
        expect(
          (await directory(original)).services.find(
            ({ appKey: key }) => key === appKey,
          )?.remoteCleanupPending,
        ).toBe(true);
        cleanupUnavailable = false;
        if (interruption === 'demotion') {
          await expect(complete()).resolves.toBe('failed');
          expect(await readMcpHostedCleanup(db, scope)).toEqual([]);
          const calls = mock.calls.length;
          await expect(complete()).resolves.toBe('failed');
          expect(mock.calls).toHaveLength(calls);
          await db`update allrice_memberships set role='member'
            where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
              and user_id=${scope.personId}`;
        }
        await expect(
          oauth.disconnect(original, appKey, 1, signal()),
        ).resolves.toMatchObject({
          connectionGeneration: 2,
          remoteCleanup: 'completed',
        });
        expect(await readMcpConnection(db, scope)).toMatchObject({
          status: 'revoked',
          composio_cleanup_account_ids: [],
        });
      },
    );

    it.each([
      { generation: 0, status: 'not_connected', expired: false },
      { generation: 2, status: 'revoked', expired: false },
      { generation: 0, status: 'not_connected', expired: true },
      { generation: 2, status: 'revoked', expired: true },
    ] as const)(
      'only reconciles DELETE at generation $generation after reloading $status (expired=$expired)',
      async ({ generation, status, expired }) => {
        const previouslyActive = generation > 0;
        const owner = await member(db, org);
        const appKey = 'gmail' as const;
        const scope = { ...mcpServiceScope(owner), appKey };
        const userId =
          'ar_' +
          createHmac('sha256', config.hosted.entitySecret)
            .update(
              `${scope.organizationId}:${scope.workspaceId}:${scope.personId}`,
            )
            .digest('hex');
        let accountId = '',
          state = '',
          allowCleanup = false;
        mock.handlers.set(
          'POST /api/v3/connected_accounts/link',
          (_request, body) => {
            const id = 'ca_' + randomUUID().replaceAll('-', '');
            accountId = id;
            state = new URL(String(body.callback_url)).searchParams.get(
              'state',
            )!;
            mock.handlers.set(`GET /api/v3/connected_accounts/${id}`, () => ({
              id,
              user_id: userId,
              toolkit: { slug: appKey },
              auth_config: { id: 'ac_gmail', is_disabled: false },
              status: 'ACTIVE',
              is_disabled: false,
              state: { val: { displayName: 'Fixture mailbox' } },
            }));
            mock.handlers.set(
              `DELETE /api/v3/connected_accounts/${id}`,
              (_request, _body, response) => {
                if (!allowCleanup) response.writeHead(502).end();
                return { success: true };
              },
            );
            return {
              connected_account_id: id,
              redirect_url: `https://connect.composio.dev/${id}`,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            };
          },
        );
        await oauth.connect(owner, appKey, origin, signal());
        let retiredAccount = accountId;
        if (previouslyActive || !expired) {
          await expect(
            oauth.complete(
              owner,
              {
                appKey,
                origin,
                accountId,
                state,
                cancelled: !previouslyActive,
              },
              signal(),
            ),
          ).resolves.toBe(previouslyActive ? 'completed' : 'cancelled');
        }
        if (previouslyActive) {
          allowCleanup = expired;
          await expect(
            oauth.disconnect(owner, appKey, 1, signal()),
          ).resolves.toMatchObject({
            connectionGeneration: generation,
            remoteCleanup: expired ? 'completed' : 'pending',
          });
          // An independent browser tab starts a new OAuth attempt before retrying cleanup.
          await oauth.connect(owner, appKey, origin, signal());
        }
        const currentAttempt = mcpOAuthStateHash(state);
        if (expired) {
          retiredAccount = accountId;
          allowCleanup = false;
          // The remote account is active but its authorization callback never arrived.
          await db`update allrice_user_mcp_oauth_attempts
            set created_at=clock_timestamp()-interval '2 minutes',
              expires_at=clock_timestamp()-interval '1 minute'
            where state_hash=${currentAttempt}`;
        }
        const shown = (await directory(owner)).services.find(
          ({ appKey: key }) => key === appKey,
        )!;
        expect(shown).toMatchObject({
          status,
          connectionGeneration: generation,
          remoteCleanupPending: true,
        });
        const before = await readMcpConnection(db, scope);
        if (expired) {
          expect(await readMcpHostedCleanup(db, scope)).toEqual([]);
          await expect(
            oauth.disconnect(
              owner,
              appKey,
              shown.connectionGeneration,
              signal(),
            ),
          ).resolves.toMatchObject({
            connectionGeneration: generation,
            remoteCleanup: 'pending',
          });
          expect(await readMcpConnection(db, scope)).toMatchObject({
            connection_generation: generation,
            credential_revision: before!.credential_revision,
            composio_cleanup_account_ids: [retiredAccount],
          });
        }
        expect(await readMcpHostedCleanup(db, scope)).toEqual([retiredAccount]);
        allowCleanup = true;
        await expect(
          oauth.disconnect(owner, appKey, shown.connectionGeneration, signal()),
        ).resolves.toMatchObject({
          connectionGeneration: generation,
          remoteCleanup: 'completed',
        });
        expect(await readMcpConnection(db, scope)).toMatchObject({
          connection_generation: generation,
          credential_revision: before!.credential_revision,
          composio_cleanup_account_ids: [],
        });
        const [attempt] =
          await db`select claim_id,hosted_cleanup_confirmed from allrice_user_mcp_oauth_attempts where state_hash=${currentAttempt}`;
        if (expired) {
          expect(attempt).toBeUndefined();
        } else {
          expect(attempt).toMatchObject(
            previouslyActive
              ? { claim_id: null }
              : { hosted_cleanup_confirmed: true },
          );
        }
        expect(
          (await directory(owner)).services.find(
            ({ appKey: key }) => key === appKey,
          ),
        ).toMatchObject({
          status,
          connectionGeneration: generation,
          remoteCleanupPending: false,
        });
      },
    );

    it('binds all four Hosted OAuth apps to their server-derived owner and revokes locally before notifying the provider', async () => {
      const scope = mcpServiceScope(user);
      const userId =
        'ar_' +
        createHmac('sha256', config.hosted.entitySecret)
          .update(`${org}:${scope.workspaceId}:${scope.personId}`)
          .digest('hex');
      const callbackUrl = new Map<string, URL>();
      const accountIds = new Map<string, string>();
      mock.handlers.set(
        'POST /api/v3/connected_accounts/link',
        (request, body) => {
          expect(request.headers['x-api-key']).toBe(config.hosted.apiKey);
          expect(body.user_id).toBe(userId);
          expect(Object.keys(body).sort()).toEqual([
            'auth_config_id',
            'callback_url',
            'user_id',
          ]);
          const app = String(body.auth_config_id).slice(3);
          expect(hosted).toContain(app);
          const id = 'ca_' + randomUUID().replaceAll('-', '');
          accountIds.set(app, id);
          callbackUrl.set(app, new URL(String(body.callback_url)));
          mock.handlers.set(`DELETE /api/v3/connected_accounts/${id}`, () => ({
            success: true,
          }));
          return {
            connected_account_id: id,
            redirect_url: `https://connect.composio.dev/${id}`,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          };
        },
      );
      mock.handlers.set(
        'POST /api/v3/tools/execute/proxy',
        (_request, body) => {
          expect(body).toMatchObject({
            connected_account_id: accountIds.get('gmail'),
            user_id: userId,
            endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
            method: 'GET',
          });
          return {
            status: 200,
            data: { emailAddress: 'mailbox@example.test' },
          };
        },
      );

      const management = createMcpServicesManagementHttp(
        signal(),
        oauth,
        async (bearer, tenant) => {
          expect(bearer).toBe('virtual_session_credential');
          expect(tenant).toEqual({
            organizationId: org,
            workspaceId: scope.workspaceId,
          });
          return user;
        },
      );
      const worker = createServer((request, response) => {
        void management(request, response).then((handled) => {
          if (!handled) response.writeHead(404).end();
        });
      });
      worker.listen(0, '127.0.0.1');
      await once(worker, 'listening');
      try {
        for (const appKey of hosted) {
          const connected = await fetch(
            `http://127.0.0.1:${(worker.address() as AddressInfo).port}/internal/mcp-services`,
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer virtual_session_credential',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                operation: 'connect',
                appKey,
                origin,
                organizationId: org,
                workspaceId: scope.workspaceId,
                sessionId: scope.loginSessionId,
              }),
              signal: signal(),
            },
          );
          expect(connected.status).toBe(200);
          expect(connected.headers.get('cache-control')).toBe(
            'private, no-store',
          );
          const id = accountIds.get(appKey)!;
          expect(await connected.json()).toMatchObject({
            authorizationUrl: `https://connect.composio.dev/${id}`,
          });
          const callback = callbackUrl.get(appKey)!;
          expect(callback.pathname).toBe('/api/v1/mcp/oauth/composio/callback');
          const payload = {
            appKey,
            origin,
            cancelled: false,
            accountId: id,
            state: callback.searchParams.get('state')!,
          };
          mock.handlers.set(`GET /api/v3/connected_accounts/${id}`, () => ({
            id,
            user_id: userId,
            auth_config: { id: config.hosted.apps[appKey], is_disabled: false },
            status: 'ACTIVE',
            toolkit: { slug: appKey },
            is_disabled: false,
            state:
              appKey === 'gmail'
                ? { val: { displayName: null } }
                : { val: { displayName: `Verified ${appKey}` } },
          }));
          await expect(oauth.complete(user, payload, signal())).resolves.toBe(
            'completed',
          );
          expect(
            (await directory(user)).services.find(
              (service) => service.appKey === appKey,
            ),
          ).toMatchObject({
            status: 'active',
            externalAccountLabel:
              appKey === 'gmail'
                ? 'mailbox@example.test'
                : `Verified ${appKey}`,
          });
        }
      } finally {
        worker.close();
        worker.closeAllConnections();
        await once(worker, 'close');
      }

      await oauth.connect(user, 'github', origin, signal());
      const inactive = accountIds.get('github')!;
      mock.handlers.set(`GET /api/v3/connected_accounts/${inactive}`, () => ({
        id: inactive,
        user_id: userId,
        auth_config: { id: 'ac_github', is_disabled: false },
        status: 'INITIATED',
        toolkit: { slug: 'github' },
        is_disabled: false,
        state: null,
      }));
      await expect(
        oauth.complete(
          user,
          {
            appKey: 'github',
            origin,
            cancelled: false,
            accountId: inactive,
            state: callbackUrl.get('github')!.searchParams.get('state')!,
          },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });

      await oauth.connect(user, 'github', origin, signal());
      const wrong = accountIds.get('github')!;
      mock.handlers.set(`GET /api/v3/connected_accounts/${wrong}`, () => ({
        id: wrong,
        user_id: 'ar_another_person',
        auth_config: { id: 'ac_github', is_disabled: false },
        status: 'ACTIVE',
        toolkit: { slug: 'github' },
        is_disabled: false,
      }));
      await expect(
        oauth.complete(
          user,
          {
            appKey: 'github',
            origin,
            cancelled: false,
            accountId: wrong,
            state: callbackUrl.get('github')!.searchParams.get('state')!,
          },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
      expect(
        (await directory(user)).services.find(
          ({ appKey }) => appKey === 'github',
        ),
      ).toMatchObject({
        status: 'active',
        externalAccountLabel: 'Verified github',
      });

      const previousGithub = (await readMcpConnection(db, {
        ...scope,
        appKey: 'github',
      }))!;
      const priorGithub = previousGithub.composio_connected_account_id!;
      await oauth.connect(user, 'github', origin, signal());
      const replacement = accountIds.get('github')!;
      expect(replacement).not.toBe(priorGithub);
      expect(mock.calls).not.toContain(
        `DELETE /api/v3/connected_accounts/${wrong}`,
      );
      mock.handlers.set(
        `GET /api/v3/connected_accounts/${replacement}`,
        () => ({
          id: replacement,
          user_id: userId,
          auth_config: { id: 'ac_github', is_disabled: false },
          status: 'ACTIVE',
          toolkit: { slug: 'github' },
          is_disabled: false,
          state: { val: { displayName: 'Verified replacement' } },
        }),
      );
      mock.handlers.set(
        `DELETE /api/v3/connected_accounts/${priorGithub}`,
        async (_request, _body, response) => {
          expect(
            await readMcpConnection(db, { ...scope, appKey: 'github' }),
          ).toMatchObject({
            status: 'active',
            composio_connected_account_id: replacement,
            composio_cleanup_account_ids: [wrong, priorGithub],
          });
          response.writeHead(502).end();
        },
      );
      await expect(
        oauth.complete(
          user,
          {
            appKey: 'github',
            origin,
            cancelled: false,
            accountId: replacement,
            state: callbackUrl.get('github')!.searchParams.get('state')!,
          },
          signal(),
        ),
      ).resolves.toBe('completed');
      expect(mock.calls).toContain(
        `DELETE /api/v3/connected_accounts/${priorGithub}`,
      );
      await expect(
        oauth.disconnect(
          user,
          'github',
          previousGithub.connection_generation,
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'MCP_CONNECTION_CHANGED' });
      expect(
        (await directory(user)).services.find(
          ({ appKey }) => appKey === 'github',
        ),
      ).toMatchObject({
        externalAccountLabel: 'Verified replacement',
        remoteCleanupPending: true,
      });
      mock.handlers.set(
        `GET /api/v3/connected_accounts/${wrong}`,
        (_request, _body, response) => {
          response.writeHead(404).end();
        },
      );
      mock.handlers.set(
        `DELETE /api/v3/connected_accounts/${priorGithub}`,
        () => ({ success: true }),
      );
      mock.handlers.set(
        `DELETE /api/v3/connected_accounts/${replacement}`,
        () => ({ success: true }),
      );
      await expect(
        oauth.disconnect(
          user,
          'github',
          previousGithub.connection_generation + 1,
          signal(),
        ),
      ).resolves.toMatchObject({ remoteCleanup: 'completed' });
      expect(
        await readMcpConnection(db, { ...scope, appKey: 'github' }),
      ).toMatchObject({ composio_cleanup_account_ids: [] });

      const id = accountIds.get('gmail')!;
      const removal = `DELETE /api/v3/connected_accounts/${id}`;
      mock.handlers.set(removal, async (_request, _body, response) => {
        expect(
          await readMcpConnection(db, { ...scope, appKey: 'gmail' }),
        ).toMatchObject({
          status: 'revoked',
          external_account_label: null,
          composio_connected_account_id: null,
          composio_cleanup_account_ids: [id],
        });
        response.writeHead(502).end();
      });
      const gmail = (await readMcpConnection(db, {
        ...scope,
        appKey: 'gmail',
      }))!;
      await expect(
        oauth.disconnect(user, 'gmail', gmail.connection_generation, signal()),
      ).resolves.toMatchObject({ remoteCleanup: 'pending' });
      mock.handlers.set(removal, () => ({ success: true }));
      await expect(
        oauth.disconnect(user, 'gmail', gmail.connection_generation, signal()),
      ).resolves.toMatchObject({ remoteCleanup: 'completed' });
      expect(
        await readMcpConnection(db, { ...scope, appKey: 'gmail' }),
      ).toMatchObject({ composio_connected_account_id: null });
    }, 30_000);
  },
);
