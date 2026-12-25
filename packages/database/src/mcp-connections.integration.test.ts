import { authorizeFixturePlatformAdministrator } from './platform-authority.fixture.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MCP_APPS,
  type RequestContext,
  type McpDiscoveredTool,
} from '@allrice/contracts';

import { createMcpStore } from './mcp-connections.ts';
import {
  githubMcpOAuthReady,
  readGithubMcpOAuthClient,
  getGithubMcpSettings,
  updateGithubMcpSettings,
  McpSettingsConflict,
} from './platform-mcp-settings.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
let admin: ReturnType<typeof postgres>;
let db: ReturnType<typeof postgres>;
const schema = `p16_mcp_${randomUUID().replaceAll('-', '')}`;
const key = 'ab'.repeat(32);
const token = 'synthetic-mcp-token-never-in-audit';
const tool: McpDiscoveredTool = {
  name: 'records.list',
  description: 'Read synthetic data',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: null,
};
async function fixture() {
  const userId = randomUUID(),
    organizationId = randomUUID(),
    workspaceId = randomUUID();
  await db`insert into allrice_users(id,email,display_name,password_hash) values(${userId},${`${userId}@example.test`},'P16 test','not-a-password')`;
  await db`insert into allrice_organizations(id,slug,name) values(${organizationId},${`p16-${organizationId}`},'P16 test')`;
  await db`insert into allrice_workspaces(id,organization_id,slug,name) values(${workspaceId},${organizationId},'default','P16 test')`;
  await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role) values(${organizationId},${workspaceId},${userId},'admin')`;
  const sessionId = randomUUID();
  await db`insert into allrice_sessions(id,user_id,token_hash,expires_at)
    values(${sessionId},${userId},${randomBytes(32).toString('hex')},now()+interval '1 hour')`;
  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId,
    actor: { type: 'user', id: userId },
    organizationId,
    workspaceId,
    authenticatedAt: new Date().toISOString(),
    memberships: [
      {
        id: randomUUID(),
        userId,
        organizationId,
        workspaceId,
        role: 'admin',
        active: true,
      },
    ],
  };
  const scope = { organizationId, workspaceId, actorId: userId };
  await authorizeFixturePlatformAdministrator(db, userId);
  const store = createMcpStore({ database: db, credentialKey: key });
  const connection = await store.create(context, {
    workspaceId,
    name: 'Synthetic MCP',
    endpoint: 'https://mcp.example.test/mcp',
    bearerToken: token,
  });
  async function discover(tools = [tool]) {
    await store.queueDiscovery(context, {
      workspaceId,
      connectionId: connection.id,
    });
    const lease = await store.claimDiscovery(randomUUID());
    expect(lease?.connectionId).toBe(connection.id);
    await store.completeDiscovery(lease!, { tools });
    return (await store.list(context, workspaceId)).find(
      (row) => row.id === connection.id,
    )!;
  }
  async function grant() {
    const discovered = await discover();
    await store.grant(context, {
      workspaceId,
      connectionId: connection.id,
      revisionId: discovered.tools[0]!.revisionId,
      allowed: true,
      risk: 'read_only',
    });
    return (await store.freeze(scope))[0]!;
  }
  return { context, scope, store, connection, discover, grant };
}
suite('P16 tenant MCP authority — actual isolated PostgreSQL', () => {
  beforeAll(async () => {
    const base = process.env.ALLRICE_TEST_DATABASE_URL;
    if (!base) throw Error('Explicit test database required');
    const url = new URL(base);
    url.search = '';
    admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(20260907,1)`;
      await tx`create extension if not exists vector with schema public`;
      await tx`create extension if not exists pg_trgm with schema public`;
    });
    await admin.unsafe(`create schema "${schema}"`);
    url.searchParams.set('options', `-csearch_path=${schema},public`);
    db = postgres(url.toString(), { max: 6, onnotice: () => {} });
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory))
      .filter((file) => file.endsWith('.sql'))
      .sort())
      await db.unsafe(await readFile(new URL(file, directory), 'utf8'));
  }, 120_000);
  afterAll(async () => {
    await db?.end({ timeout: 5 });
    if (admin && /^p16_mcp_[a-f0-9]{32}$/.test(schema))
      await admin.unsafe(`drop schema "${schema}" cascade`);
    await admin?.end({ timeout: 5 });
  });
  it('saves a split deployment employee callback and hides readiness after capability removal', async () => {
    const f = await fixture();
    const callbackUrl =
      'https://app.example.test/api/v1/connections/github/callback';
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'cloud');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'split');
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://app.example.test');
    vi.stubEnv('ALLRICE_ADMIN_PUBLIC_URL', 'https://admin.example.test');
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'github,cloudMcp');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', key);
    try {
      const previous = await getGithubMcpSettings(f.context, db);
      expect(previous.callbackUrl).toBe(callbackUrl);
      const input = {
        expectedRevision: previous.revision,
        clientId: 'split-oauth-fixture',
        callbackUrl,
        clientSecret: 'fixture-secret-for-split-oauth',
      };
      const options = { database: db, credentialKey: key };
      await expect(
        updateGithubMcpSettings(
          f.context,
          {
            ...input,
            callbackUrl: callbackUrl.replace('app.example', 'admin.example'),
          },
          options,
        ),
      ).rejects.toMatchObject({ code: 'MCP_DENIED' });
      const saved = await updateGithubMcpSettings(f.context, input, options);
      expect(saved).toMatchObject({ ready: true, callbackUrl });
      expect(await githubMcpOAuthReady(db)).toBe(true);
      const rewrite = () =>
        updateGithubMcpSettings(
          f.context,
          { ...input, expectedRevision: saved.revision },
          options,
        );
      const loadClient = () =>
        readGithubMcpOAuthClient(db, Buffer.from(key, 'hex'));
      await expect(loadClient()).resolves.toMatchObject({ callbackUrl });
      vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '0');
      await expect(rewrite()).rejects.toMatchObject({ code: 'MCP_DENIED' });
      await expect(loadClient()).rejects.toMatchObject({
        code: 'MCP_CREDENTIAL_UNAVAILABLE',
      });
      expect(await githubMcpOAuthReady(db)).toBe(false);
      expect(await getGithubMcpSettings(f.context, db)).toMatchObject({
        secretConfigured: true,
        ready: false,
      });
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'dev');
      expect(await githubMcpOAuthReady(db)).toBe(false);
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'cloud');
      vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
      for (const capabilities of ['github', 'cloudMcp']) {
        vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', capabilities);
        await expect(rewrite()).rejects.toMatchObject({ code: 'MCP_DENIED' });
        await expect(loadClient()).rejects.toMatchObject({
          code: 'MCP_CREDENTIAL_UNAVAILABLE',
        });
        expect(await githubMcpOAuthReady(db)).toBe(false);
        expect(await getGithubMcpSettings(f.context, db)).toMatchObject({
          secretConfigured: true,
          ready: false,
        });
      }
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'github,cloudMcp');
      await db`update allrice_sessions set revoked_at=now() where id=${f.context.sessionId}`;
      await expect(rewrite()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect((await getGithubMcpSettings(f.context, db)).revision).toBe(
        saved.revision,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('uses the same installed provider identity for new and retained endpoints', async () => {
    const f = await fixture();
    const store = createMcpStore({
      database: db,
      credentialKey: key,
      memberManaged: true,
    });
    const preset = new URL(MCP_APPS.github.endpoint);
    const legacyEndpoint = `HTTPS://${preset.hostname.toUpperCase()}:443${preset.pathname}`;
    const input = {
      workspaceId: f.scope.workspaceId,
      name: 'Installed service',
      endpoint: legacyEndpoint,
      bearerToken: token,
    };
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', key);
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp,github');
    try {
      const connection = await store.create(f.context, input);
      expect(connection.endpoint).toBe(preset.href);
      await db`update allrice_mcp_binding_config set endpoint=${legacyEndpoint}
        where binding_id=${connection.id}`;
      expect((await store.create(f.context, input)).id).toBe(connection.id);
      expect(
        (
          await store.memberConnection(
            f.context,
            f.scope.workspaceId,
            connection.id,
          )
        ).id,
      ).toBe(connection.id);

      const workerId = randomUUID();
      const lease = await store.claimDiscovery(workerId);
      expect(lease?.connectionId).toBe(connection.id);
      await expect(store.discoveryCredential(lease!)).resolves.toBe(token);
      await store.completeDiscovery(lease!, { tools: [tool] });
      const ready = await store.memberConnection(
        f.context,
        f.scope.workspaceId,
        connection.id,
      );
      await store.grant(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: connection.id,
        revisionId: ready.tools[0]!.revisionId,
        allowed: true,
        risk: 'read_only',
      });
      const frozen = await store.freeze(f.scope);
      expect(frozen.map(({ connectionId }) => connectionId)).toEqual([
        connection.id,
      ]);
      await store.queueDiscovery(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: connection.id,
      });
      const inFlight = await store.claimDiscovery(workerId);
      expect(inFlight?.connectionId).toBe(connection.id);

      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp');
      await expect(store.create(f.context, input)).rejects.toMatchObject({
        code: 'MCP_UNAVAILABLE',
      });
      await expect(
        store.memberConnection(f.context, f.scope.workspaceId, connection.id),
      ).rejects.toMatchObject({ code: 'MCP_DENIED' });
      await expect(store.discoveryCredential(inFlight!)).rejects.toMatchObject({
        code: 'MCP_DISCOVERY_STALE',
      });
      await expect(
        store.assertAuthorized(f.scope, frozen[0]!),
      ).rejects.toMatchObject({
        code: 'MCP_DENIED',
      });
      expect(await store.freeze(f.scope)).toEqual([]);
      expect(
        (await store.list(f.context, f.scope.workspaceId)).map(({ id }) => id),
      ).toEqual([f.connection.id]);

      await db`update allrice_mcp_binding_config
        set discovery_lease_expires_at=clock_timestamp()-interval '1 second'
        where binding_id=${connection.id}`;
      await f.discover();
      await store.setMemberConnected(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: connection.id,
        connected: false,
        remove: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('adopts the exact retained internationalized endpoint and validates the serialized length before writing', async () => {
    const f = await fixture();
    const store = createMcpStore({ database: db, memberManaged: true });
    let managedConnectionId: string | undefined;
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', key);
    try {
      const legacy = 'https://bücher.example.test/mcp';
      const input = {
        workspaceId: f.scope.workspaceId,
        name: 'International service',
        endpoint: legacy,
      };
      const original = await store.create(f.context, input);
      managedConnectionId = original.id;
      await db`update allrice_mcp_binding_config set endpoint=${legacy} where binding_id=${original.id}`;
      await db`update allrice_connector_bindings set resource_scope=jsonb_set(resource_scope,'{endpoint}',to_jsonb(${legacy}::text)) where id=${original.id}`;
      const canonical = new URL(legacy).href;
      const adopted = await store.create(f.context, {
        ...input,
        endpoint: canonical,
      });
      expect(adopted).toMatchObject({
        id: original.id,
        endpoint: canonical,
        revision: original.revision,
      });
      expect(
        (
          await store.memberConnection(
            f.context,
            f.scope.workspaceId,
            original.id,
          )
        ).endpoint,
      ).toBe(canonical);
      await expect(
        store.create(f.context, {
          ...input,
          endpoint: `https://service.example.test/${'文'.repeat(300)}`,
        }),
      ).rejects.toThrow();
      const rows =
        await db`select c.binding_id,c.endpoint,b.resource_scope->>'endpoint' as resource_endpoint
        from allrice_mcp_binding_config c join allrice_connector_bindings b on b.id=c.binding_id
        where c.workspace_id=${f.scope.workspaceId} and c.managed_by=${f.scope.actorId}`;
      expect(rows).toEqual([
        {
          binding_id: original.id,
          endpoint: canonical,
          resource_endpoint: canonical,
        },
      ]);
    } finally {
      try {
        if (managedConnectionId)
          await store.setMemberConnected(f.context, {
            workspaceId: f.scope.workspaceId,
            connectionId: managedConnectionId,
            connected: false,
            remove: true,
          });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it('encrypts platform OAuth secrets, isolates member callbacks, and relays only live GitHub state to its saved tenant', async () => {
    const f = await fixture();
    const clientSecret = 'synthetic-platform-client-secret';
    const callbackUrl =
      'https://admin.example.test/api/v1/connections/github/callback';
    const previous = await getGithubMcpSettings(f.context, db);
    const settings = await updateGithubMcpSettings(
      f.context,
      {
        expectedRevision: previous.revision,
        clientId: 'synthetic-client-id',
        clientSecret,
        callbackUrl,
      },
      { database: db, credentialKey: key },
    );
    expect(settings).toMatchObject({ secretConfigured: true, ready: true });
    expect(JSON.stringify(settings)).not.toContain(clientSecret);
    const rows =
      await db`select value from allrice_runtime_metadata where key='platform-mcp-oauth:github'`;
    expect(JSON.stringify(rows)).not.toContain(clientSecret);
    await expect(
      updateGithubMcpSettings(
        f.context,
        {
          expectedRevision: previous.revision,
          clientId: 'synthetic-client-id',
          clientSecret,
          callbackUrl,
        },
        { database: db, credentialKey: key },
      ),
    ).rejects.toBeInstanceOf(McpSettingsConflict);
    const user = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash) values(${user},${`${user}@example.test`},'Member','synthetic')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role) values(${f.scope.organizationId},${f.scope.workspaceId},${user},'member')`;
    const other: RequestContext = {
      ...f.context,
      actor: { type: 'user', id: user },
      memberships: f.context.memberships.map((m) => ({
        ...m,
        userId: user,
        role: 'member',
      })),
    };
    await expect(getGithubMcpSettings(other, db)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(
      updateGithubMcpSettings(
        other,
        {
          expectedRevision: settings.revision,
          clientId: 'synthetic-client-id',
          clientSecret,
          callbackUrl,
        },
        { database: db, credentialKey: key },
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const store = createMcpStore({
      database: db,
      credentialKey: key,
      memberManaged: true,
    });
    const connection = await store.create(f.context, {
      workspaceId: f.scope.workspaceId,
      name: 'GitHub',
      endpoint: 'https://api.githubcopilot.com/mcp/',
    });
    const input = {
      workspaceId: f.scope.workspaceId,
      connectionId: connection.id,
      redirectUrl: 'https://tenant.example.test/api/v1/connections/callback',
      returnSessionId: randomUUID(),
    };
    await store.beginOAuth(f.context, input);
    const lease = await store.claimDiscovery(randomUUID());
    expect(lease?.connectionId).toBe(connection.id);
    const session = (await store.oauthSession({ lease: lease! }))!;
    expect(session.data).toMatchObject({
      preset: 'github',
      redirectUrl: callbackUrl,
      returnUrl: input.redirectUrl,
      returnSessionId: input.returnSessionId,
      clientInformation: { client_secret: clientSecret },
    });
    session.data.authorizationUrl =
      'https://github.com/login/oauth/authorize?synthetic=1';
    await session.save(session.data, 'redirect');
    await store.completeDiscovery(lease!, { errorCode: 'MCP_AUTH_REQUIRED' });
    const state = session.data.state;
    const returned = await store.githubOAuthReturn({
      state,
      code: 'synthetic-code',
      callbackUrl,
    });
    expect(new URL(returned).origin).toBe('https://tenant.example.test');
    await expect(
      store.githubOAuthReturn({
        state,
        code: 'synthetic-code',
        callbackUrl: 'https://evil.test/api/v1/connections/github/callback',
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      store.completeOAuthCallback(other, { state, code: 'synthetic-code' }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      store.completeOAuthCallback(
        { ...f.context, organizationId: randomUUID() },
        { state, code: 'synthetic-code' },
      ),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    expect(
      await store.completeOAuthCallback(f.context, {
        state,
        code: 'synthetic-code',
      }),
    ).toEqual({
      workspaceId: input.workspaceId,
      connectionId: connection.id,
      returnSessionId: input.returnSessionId,
    });
    await expect(
      store.completeOAuthCallback(f.context, { state, code: 'replay' }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      store.githubOAuthReturn({ state, code: 'replay', callbackUrl }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await store.beginOAuth(f.context, input);
    const nextLease = (await store.claimDiscovery(randomUUID()))!;
    const nextSession = (await store.oauthSession({ lease: nextLease }))!;
    nextSession.data.authorizationUrl =
      'https://github.com/login/oauth/authorize';
    await nextSession.save(nextSession.data, 'redirect');
    await store.completeDiscovery(nextLease, {
      errorCode: 'MCP_AUTH_REQUIRED',
    });
    await db`update allrice_mcp_binding_config set oauth_expires_at=clock_timestamp()-interval '1 second' where binding_id=${connection.id}`;
    await expect(
      store.oauthAuthorizationUrl(f.context, input.workspaceId, connection.id),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      store.githubOAuthReturn({
        state: nextSession.data.state,
        code: 'expired',
        callbackUrl,
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await store.setMemberConnected(f.context, {
      ...input,
      connected: false,
      remove: true,
    });
    const audit =
      await db`select metadata from allrice_audit_events where organization_id=${f.scope.organizationId}`;
    expect(JSON.stringify(audit)).not.toContain(clientSecret);
    expect(
      JSON.stringify(await store.list(f.context, f.scope.workspaceId)),
    ).not.toContain(clientSecret);
  });
  it('keeps personal applications private from other members and deletes credentials without reconnecting on rediscovery', async () => {
    const f = await fixture();
    const store = createMcpStore({
      database: db,
      credentialKey: key,
      memberManaged: true,
    });
    await db`update allrice_memberships set role='member' where user_id=${f.context.actor.id}`;
    f.context.memberships[0]!.role = 'member';
    const connection = await store.create(f.context, {
      workspaceId: f.scope.workspaceId,
      name: 'Personal',
      endpoint: 'https://personal.example.test/mcp',
      bearerToken: token,
    });
    const user = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash) values(${user},${`${user}@example.test`},'Other member','synthetic')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role) values(${f.scope.organizationId},${f.scope.workspaceId},${user},'member')`;
    const other: RequestContext = {
      ...f.context,
      actor: { type: 'user', id: user },
      memberships: f.context.memberships.map((m) => ({ ...m, userId: user })),
    };
    expect(
      (await store.list(other, f.scope.workspaceId)).map((c) => c.id),
    ).not.toContain(connection.id);
    await expect(
      store.memberConnection(other, f.scope.workspaceId, connection.id),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      store.setMemberConnected(other, {
        workspaceId: f.scope.workspaceId,
        connectionId: connection.id,
        connected: false,
        remove: true,
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await store.setMemberConnected(f.context, {
      workspaceId: f.scope.workspaceId,
      connectionId: connection.id,
      connected: false,
      remove: true,
    });
    const [removed] =
      await db`select credential_envelope,oauth_envelope from allrice_mcp_binding_config where binding_id=${connection.id}`;
    expect(removed).toMatchObject({
      credential_envelope: {},
      oauth_envelope: null,
    });
    const reused = await store.create(f.context, {
      workspaceId: f.scope.workspaceId,
      name: 'Same app',
      endpoint: connection.endpoint,
    });
    expect(reused).toMatchObject({
      id: connection.id,
      disconnected: true,
      removed: true,
    });
    await expect(
      store.queueDiscovery(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: connection.id,
      }),
    ).rejects.toThrow();
    expect(
      await f.store.list(other, f.scope.workspaceId).catch(() => []),
    ).toEqual([]);
  });
  it('uses existing connector authority, encrypts the tenant credential and never returns it', async () => {
    const f = await fixture();
    const [binding] =
      await db`select * from allrice_connector_bindings where id=${f.connection.id}`;
    expect(binding?.connector_id).toBe(f.connection.definitionId);
    const [config] =
      await db`select credential_envelope from allrice_mcp_binding_config where binding_id=${f.connection.id}`;
    expect(JSON.stringify(config)).not.toContain(token);
    expect(
      JSON.stringify(await f.store.list(f.context, f.scope.workspaceId)),
    ).not.toContain(token);
    const audits =
      await db`select * from allrice_audit_events where resource_id=${f.connection.id}`;
    expect(JSON.stringify(audits)).not.toContain(token);
  });
  it('does not trust an old admin membership snapshot after current membership is revoked', async () => {
    const f = await fixture();
    await db`update allrice_memberships set active=false where user_id=${f.scope.actorId}`;
    await expect(
      f.store.list(f.context, f.scope.workspaceId),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.rotate(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: f.connection.id,
        bearerToken: 'new-synthetic-token',
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.queueDiscovery(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: f.connection.id,
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
  });
  it('defaults each discovered tool to denied and requires an exact explicit grant', async () => {
    const f = await fixture();
    const discovered = await f.discover();
    expect(discovered.tools[0]?.allowed).toBe(false);
    expect(await f.store.freeze(f.scope)).toEqual([]);
    const frozen = await f.grant();
    await expect(
      f.store.assertAuthorized(f.scope, frozen),
    ).resolves.toMatchObject({ endpoint: f.connection.endpoint });
    expect(await f.store.executionCredential(f.scope, frozen)).toBe(token);
  });
  it('rejects cross-tenant administration, frozen tools and decryption', async () => {
    const f = await fixture();
    const other = await fixture();
    const frozen = await f.grant();
    await expect(
      f.store.assertAuthorized(other.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.executionCredential(other.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.revoke(other.context, {
        workspaceId: other.scope.workspaceId,
        connectionId: f.connection.id,
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.list({ ...f.context, memberships: [] }, f.scope.workspaceId),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
  });
  it('fails closed when schema changes and preserves immutable old discovery evidence', async () => {
    const f = await fixture();
    const frozen = await f.grant();
    const changed = await f.discover([
      { ...tool, description: 'new revision' },
    ]);
    expect(changed.tools[0]?.allowed).toBe(false);
    await expect(
      f.store.assertAuthorized(f.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    const [old] =
      await db`select definition from allrice_mcp_tool_revisions where id=${frozen.toolRevisionId}`;
    expect(old?.definition).toEqual(tool);
  });
  it('revokes removed tools and does not restore grants when a tool reappears', async () => {
    const f = await fixture();
    const frozen = await f.grant();
    await f.discover([]);
    await expect(
      f.store.assertAuthorized(f.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    const restored = await f.discover();
    expect(restored.tools[0]?.allowed).toBe(false);
  });
  it('rotation invalidates previous snapshots and encrypts the replacement under tenant AAD', async () => {
    const f = await fixture();
    const frozen = await f.grant();
    await f.store.rotate(f.context, {
      workspaceId: f.scope.workspaceId,
      connectionId: f.connection.id,
      bearerToken: 'new-synthetic-token',
    });
    await expect(
      f.store.executionCredential(f.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    expect(await f.store.freeze(f.scope)).toEqual([]);
    const replacement = await f.grant();
    expect(await f.store.executionCredential(f.scope, replacement)).toBe(
      'new-synthetic-token',
    );
    await expect(
      createMcpStore({
        database: db,
        credentialKey: 'cd'.repeat(32),
      }).executionCredential(f.scope, replacement),
    ).rejects.toMatchObject({ code: 'MCP_CREDENTIAL_UNAVAILABLE' });
  });
  it('revoke blocks both existing tool authorization and queued discovery', async () => {
    const f = await fixture();
    const frozen = await f.grant();
    await f.store.revoke(f.context, {
      workspaceId: f.scope.workspaceId,
      connectionId: f.connection.id,
    });
    await expect(
      f.store.assertAuthorized(f.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    await expect(
      f.store.queueDiscovery(f.context, {
        workspaceId: f.scope.workspaceId,
        connectionId: f.connection.id,
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
  });
  it('claims discovery once and fences revoked or stale receipts', async () => {
    const f = await fixture();
    await f.store.queueDiscovery(f.context, {
      workspaceId: f.scope.workspaceId,
      connectionId: f.connection.id,
    });
    const leases = await Promise.all([
      f.store.claimDiscovery(randomUUID()),
      f.store.claimDiscovery(randomUUID()),
    ]);
    expect(leases.filter(Boolean)).toHaveLength(1);
    const lease = leases.find(Boolean)!;
    expect(await f.store.discoveryCredential(lease)).toBe(token);
    await f.store.revoke(f.context, {
      workspaceId: f.scope.workspaceId,
      connectionId: f.connection.id,
    });
    await expect(
      f.store.completeDiscovery(lease, { tools: [tool] }),
    ).rejects.toMatchObject({ code: 'MCP_DISCOVERY_STALE' });
  });
  it('rejects frozen schema tampering and database ciphertext transplant', async () => {
    const f = await fixture();
    const frozen = await f.grant();
    await expect(
      f.store.assertAuthorized(f.scope, {
        ...frozen,
        inputSchema: { type: 'object' },
      }),
    ).rejects.toMatchObject({ code: 'MCP_DENIED' });
    const other = await fixture();
    const [otherCipher] =
      await db`select credential_envelope from allrice_mcp_binding_config where binding_id=${other.connection.id}`;
    await db`update allrice_mcp_binding_config set credential_envelope=${db.json(otherCipher!.credential_envelope)} where binding_id=${f.connection.id}`;
    await expect(
      f.store.executionCredential(f.scope, frozen),
    ).rejects.toMatchObject({ code: 'MCP_CREDENTIAL_UNAVAILABLE' });
  });
});
