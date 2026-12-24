import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestContext } from '@allrice/contracts';
import {
  mcpOAuthStateHash,
  mcpServiceScope,
  readMcpConnection,
  readMcpServiceDirectory,
  projectMcpServiceDirectory,
  readMcpServiceEmployees,
  setMcpServiceEmployees,
  seal,
} from '@allrice/database/mcp-services';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { mcpServiceQueryProbe } from '../../../../packages/database/src/mcp-services/query-probe.fixture.ts';
import {
  organizationFeishuSecretAAD,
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
  scope: 'offline_access',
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
      return projectMcpServiceDirectory(
        await readMcpServiceDirectory(ctx, db),
        await oauth.feishuBinding(ctx),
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
      expect(await oauth.feishuBinding(user)).toBeNull();
      await db`update allrice_organization_oauth_apps set enabled=true where organization_id=${org}`;
      expect(await oauth.feishuBinding(user)).toBeNull();
      await db`delete from allrice_organization_oauth_apps`;
      await db`update allrice_organizations set slug='renamed' where id=${org}`;
      await db`update allrice_organizations set slug='bplabs' where id=${companyId}`;
      expect(await oauth.feishuBinding(user)).toBeNull();
      expect(await oauth.feishuBinding(otherCompany)).toBeNull();
      await db`update allrice_organizations set slug='other' where id=${companyId}`;
      await db`update allrice_organizations set slug='bplabs' where id=${org}`;
    });

    it('claims once across Worker instances, binds the original login, and preserves the live connection until publication', async () => {
      const link = await feishuLink();
      const state = link.searchParams.get('state')!;
      expect(link.searchParams.get('scope')).toBe('offline_access');
      const [attempt] = await db`select * from allrice_user_mcp_oauth_attempts`;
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
        return tokenBody;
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
        ).rejects.toMatchObject({ code: 'MCP_OAUTH_ATTEMPT_INVALID' });
        expect(mock.calls.filter((path) => path === tokenPath)).toHaveLength(1);
      } finally {
        release.resolve();
        await expect(sent).resolves.toBe('completed');
      }
      const [row] =
        await db`select status,connection_generation,credential_revision,encrypted_credentials from allrice_user_mcp_connections where app_key='feishu'`;
      expect(row).toMatchObject({
        status: 'active',
        connection_generation: 1,
        credential_revision: 1,
      });
      expect(JSON.stringify(row?.encrypted_credentials)).not.toContain(
        tokenBody.refresh_token,
      );
      expect((await directory(user)).services[0]).toMatchObject({
        status: 'active',
        externalAccountLabel: 'Fixture Author · Fixture Inc',
      });
      for (const ctx of [neighbor, otherWorkspace]) {
        expect((await directory(ctx)).services[0]).toMatchObject({
          status: 'not_connected',
          externalAccountLabel: null,
        });
      }
      await feishuLink();
      expect((await directory(user)).services[0]?.status).toBe('active');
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
      try {
        for (const size of [0, 1, 8, 50]) {
          for (let index = ids.length; index < size; index++)
            ids.push(await employee(db, user, `Employee ${index}`));
          const directory = await measured(() =>
            readMcpServiceDirectory(user, monitored),
          );
          const read = await measured(() =>
            readMcpServiceEmployees(user, 'feishu', binding, monitored),
          );
          expect(read.result.employees).toHaveLength(size);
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
        await expect(
          oauth.disconnect(user, 'feishu', signal()),
        ).resolves.toEqual({
          status: 'revoked',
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

    it('refreshes one time across Workers, then fences a refresh whose response was lost', async () => {
      const scope = { ...mcpServiceScope(user), appKey: 'feishu' as const };
      async function ageAccess(
        refreshToken: string,
        refreshLifetime = 600_000,
      ) {
        const row = (await readMcpConnection(db, scope))!;
        const envelope = encryptFeishuCredentials(
          {
            accessToken: 'expired-fixture',
            refreshToken,
            accessExpiresAt: Date.now() - 1000,
            refreshExpiresAt: Date.now() + refreshLifetime,
            scope: 'offline_access',
          },
          Buffer.from(key, 'hex'),
          scope,
          row.connection_generation,
          binding.appId,
        );
        await db`update allrice_user_mcp_connections set encrypted_credentials=${db.json(envelope)}
        where organization_id=${org} and workspace_id=${scope.workspaceId}
          and person_id=${scope.personId} and app_key='feishu'`;
      }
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
          access_token: 'new-access',
          refresh_token: 'next-refresh',
        };
      });
      const otherWorker = createMcpServicesOAuth({
        sql: db,
        configuration: config,
        fetchProvider: mock.fetchProvider,
      });
      const refreshing = oauth.refreshFeishu(user, signal());
      try {
        await entered.promise;
        await expect(
          otherWorker.refreshFeishu(user, signal()),
        ).rejects.toMatchObject({ code: 'MCP_REFRESH_IN_PROGRESS' });
        expect(sends).toBe(1);
      } finally {
        release.resolve();
        await expect(refreshing).resolves.toMatchObject({
          accessToken: 'new-access',
          refreshToken: 'next-refresh',
        });
      }
      await expect(
        otherWorker.refreshFeishu(user, signal()),
      ).resolves.toMatchObject({ accessToken: 'new-access' });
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
      await expect(
        otherWorker.refreshFeishu(user, signal()),
      ).rejects.toMatchObject({ code: 'MCP_REAUTHORIZATION_REQUIRED' });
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
            ...(appKey !== 'gmail' && {
              state: { val: { displayName: `Verified ${appKey}` } },
            }),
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

      const priorGithub = (await readMcpConnection(db, {
        ...scope,
        appKey: 'github',
      }))!.composio_connected_account_id;
      await oauth.connect(user, 'github', origin, signal());
      const replacement = accountIds.get('github')!;
      expect(replacement).not.toBe(priorGithub);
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
        async () => {
          expect(
            await readMcpConnection(db, { ...scope, appKey: 'github' }),
          ).toMatchObject({
            status: 'active',
            composio_connected_account_id: replacement,
          });
          return { success: true };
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

      const id = accountIds.get('gmail')!;
      const removal = `DELETE /api/v3/connected_accounts/${id}`;
      mock.handlers.set(removal, async (_request, _body, response) => {
        expect(
          await readMcpConnection(db, { ...scope, appKey: 'gmail' }),
        ).toMatchObject({
          status: 'revoked',
          external_account_label: null,
          composio_connected_account_id: id,
        });
        response.writeHead(502).end();
      });
      await expect(
        oauth.disconnect(user, 'gmail', signal()),
      ).resolves.toMatchObject({ remoteCleanup: 'pending' });
      mock.handlers.set(removal, () => ({ success: true }));
      await expect(
        oauth.disconnect(user, 'gmail', signal()),
      ).resolves.toMatchObject({ remoteCleanup: 'completed' });
      expect(
        await readMcpConnection(db, { ...scope, appKey: 'gmail' }),
      ).toMatchObject({ composio_connected_account_id: null });
    }, 30_000);
  },
);
