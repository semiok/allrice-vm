import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpConnectionSchema } from '@allrice/contracts';
import {
  authenticateSession,
  createMcpStore,
  createSession,
} from '@allrice/database';
import {
  GET as connections,
  POST as connect,
} from '../../apps/web/app/api/v1/connections/route';
import { GET as employees } from '../../apps/web/app/api/v1/employees/route';
import { GET as employeeInstances } from '../../apps/web/app/api/v1/employee-instances/route';
import * as database from '../../packages/database/src/core/client.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from '../../packages/database/src/employees/employee-config.ts';
import { ensureGeneralEmployeeInstance } from '../../packages/database/src/employees/employee-instances.ts';
import { authorizeFixturePlatformAdministrator } from '../../packages/database/src/platform-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../packages/database/src/runtime.fixture.ts';

const credentials = vi.hoisted(() => ({ token: '' }));
vi.mock('../../apps/web/node_modules/next/headers.js', () => ({
  async cookies() {
    return {
      get(name: string) {
        if (name === 'allrice_session') return { value: credentials.token };
      },
    };
  },
}));

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'member MCP and retained employee Hub HTTP queries on PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', 'a1'.repeat(32));
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      try {
        await fixture?.close();
      } finally {
        vi.unstubAllEnvs();
      }
    }, 30_000);

    async function account() {
      const db = fixture.db;
      const userId = randomUUID();
      const organizationId = randomUUID();
      const workspaceId = randomUUID();
      await db`insert into allrice_users(id,email,display_name,password_hash)
        values(${userId},${userId + '@example.test'},'W2 member','not-a-password')`;
      await db`insert into allrice_organizations(id,slug,name,managed_employee_roster)
        values(${organizationId},${organizationId},'W2 isolated tenant',true)`;
      await db`insert into allrice_workspaces(id,organization_id,slug,name)
        values(${workspaceId},${organizationId},'default','W2 workspace')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
        values(${organizationId},${workspaceId},${userId},'member')`;
      const { token } = await createSession(userId);
      const context = await authenticateSession(token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('Synthetic fixture account could not sign in');
      const request = (
        path: string,
        body?: object,
        extra: Record<string, string> = {},
      ) => {
        credentials.token = token;
        const url = new URL(path, 'https://member.example.test');
        url.searchParams.set('workspaceId', workspaceId);
        return new Request(url, {
          headers: {
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            ...extra,
            ...(body && {
              'content-type': 'application/json',
              origin: url.origin,
            }),
          },
          ...(body && { method: 'POST', body: JSON.stringify(body) }),
        });
      };
      return { db, context, userId, organizationId, workspaceId, request };
    }

    async function measure(
      label: string,
      operation: () => Promise<Response>,
      explain = false,
    ) {
      const { db } = fixture;
      const debug = db.options.debug;
      const queries: string[] = [];
      const connections = new Set<number>();
      let plan: (() => Promise<unknown>) | undefined;
      db.options.debug = (connection, query, parameters) => {
        if (query.includes('pg_catalog.pg_type')) return;
        const statement = query.replaceAll(/\s+/g, ' ').trim();
        queries.push(statement);
        connections.add(connection);
        if (
          explain &&
          (statement.startsWith('with visible as (') ||
            statement.startsWith(
              'select binding_id from allrice_mcp_binding_config',
            ))
        ) {
          const bind = [...parameters];
          plan = () =>
            db.unsafe('explain (analyze, buffers, format json) ' + query, bind);
        }
      };
      const startedAt = performance.now();
      let response: Response;
      try {
        response = await operation();
      } finally {
        db.options.debug = debug;
      }
      const counts = {
        label,
        queries: queries.length,
        connections: connections.size,
        inserts: queries.filter((value) => /^insert into/i.test(value)).length,
        lockingStatements: queries.filter((value) =>
          /\bfor (update|share|no key update)\b|\bpg_advisory_xact_lock\b/.test(
            value,
          ),
        ).length,
        durationMs: Math.round(performance.now() - startedAt),
      };
      console.info('W2D_HTTP_PG', JSON.stringify(counts));
      if (plan) console.info('W2D_LIST_PLAN', JSON.stringify(await plan()));
      expect(response.status, await response.clone().text()).toBe(200);
      return { counts, body: await response.json() };
    }

    async function seedConnection(
      member: Awaited<ReturnType<typeof account>>,
      index: number,
      shared = false,
    ) {
      return createMcpStore({
        database: member.db,
        memberManaged: !shared,
      }).create(member.context, {
        workspaceId: member.workspaceId,
        name: 'Fixture connection ' + index,
        endpoint: `https://mcp-${index}.example.test/mcp`,
      });
    }

    it('returns every authorized personal and shared binding with a fixed GET SQL budget', async () => {
      const member = await account();
      await authorizeFixturePlatformAdministrator(member.db, member.userId);
      await connections(member.request('/api/v1/connections'));
      const samples: number[] = [];
      const expectedIds: string[] = [];
      for (const size of [0, 1, 8, 16, 32]) {
        while (expectedIds.length < size) {
          const index = expectedIds.length;
          expectedIds.push(
            (await seedConnection(member, index, index >= 16)).id,
          );
        }
        const { counts, body } = await measure(
          'mcp.get.' + size,
          () => connections(member.request('/api/v1/connections')),
          size === 32,
        );
        const rows = McpConnectionSchema.array().parse(body.connections);
        expect(rows.map(({ id }) => id)).toEqual([...expectedIds].sort());
        expect(counts.lockingStatements).toBe(0);
        samples.push(counts.queries);
      }
      expect(samples).toEqual(Array(5).fill(samples[0]));
      expect(samples[0]).toBeLessThanOrEqual(6);
    });

    it('configures one official connection without reading any other connector and rejects a stale login', async () => {
      const samples: number[] = [];
      for (const size of [0, 8]) {
        const member = await account();
        await connections(member.request('/api/v1/connections'));
        for (let index = 0; index < size; index++)
          await seedConnection(member, index);
        const input = {
          appId: 'github',
          method: 'token',
          workspaceId: member.workspaceId,
          bearerToken: 'synthetic-connect-fixture-token',
        };
        const { counts, body } = await measure('mcp.post.' + size, () =>
          connect(member.request('/api/v1/connections', input)),
        );
        const connection = McpConnectionSchema.parse(body.connection);
        expect(connection).toMatchObject({
          name: 'GitHub',
          credentialConfigured: true,
        });
        const [stored] =
          await member.db`select managed_by,revision from allrice_mcp_binding_config
          where binding_id=${connection.id} and workspace_id=${member.workspaceId}`;
        expect(stored).toMatchObject({
          managed_by: member.userId,
          revision: connection.revision,
        });
        samples.push(counts.queries);
      }
      expect(samples[1]).toBe(samples[0]);
      expect(samples[0]).toBeLessThanOrEqual(28);
      const member = await account();
      const mismatched = await connect(
        member.request(
          '/api/v1/connections',
          {
            appId: 'github',
            method: 'token',
            workspaceId: member.workspaceId,
            bearerToken: 'synthetic-stale-login-token',
          },
          { 'x-allrice-expected-session-id': randomUUID() },
        ),
      );
      expect(mismatched.status).toBe(401);
      const [remaining] = await member.db`select count(*)::integer count
        from allrice_mcp_binding_config where workspace_id=${member.workspaceId}`;
      expect(remaining?.count).toBe(0);
    });

    async function seedAssignment(
      member: Awaited<ReturnType<typeof account>>,
      index: number,
    ) {
      const { db, organizationId, workspaceId, userId } = member;
      const id = randomUUID(),
        employeeId = randomUUID(),
        versionId = randomUUID();
      const manifest = employeeManifest({
        key: 'fixture-hub-' + index,
        name: 'Fixture employee ' + index,
        description: 'A retained assignment',
        role: 'Fixture collaborator',
      });
      await db.begin(async (tx) => {
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          values(${employeeId},${organizationId},${workspaceId},${manifest.key},${manifest.name})`;
        await tx`insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,
           description,manifest,provider_snapshot,skill_version_ids,config_checksum)
          values(${versionId},${organizationId},${workspaceId},${employeeId},1,
            ${manifest.name},${manifest.provider.model},${manifest.systemPrompt},
            ${tx.json(manifest.capabilities)},${manifest.description},${tx.json(manifest)},
            ${tx.json(manifest.provider)},'[]',${employeeManifestChecksum(manifest)})`;
        await tx`insert into allrice_employee_assignments
          (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
          values(${id},${organizationId},${workspaceId},${employeeId},${versionId},${userId},${index === 0})`;
      });
      return id;
    }

    it('lists 1, 8 and 50 materialized assignments with zero INSERTs and materializes only the remaining legacy assignments', async () => {
      const member = await account();
      const ids: string[] = [];
      const reports = [];
      for (const size of [1, 8, 50]) {
        while (ids.length < size) {
          const id = await seedAssignment(member, ids.length);
          await ensureGeneralEmployeeInstance(member.db, id);
          ids.push(id);
        }
        const hub = await measure('hub.employees.' + size, () =>
          employees(member.request('/api/v1/employees')),
        );
        expect(hub.body.employeeHub.assignments).toHaveLength(size);
        const instances = await measure('hub.instances.' + size, () =>
          employeeInstances(member.request('/api/v1/employee-instances')),
        );
        expect(
          instances.body.instances.map(({ id }: { id: string }) => id).sort(),
        ).toEqual([...ids].sort());
        reports.push(hub.counts, instances.counts);
      }
      const missing = await Promise.all(
        [50, 51, 52].map((index) => seedAssignment(member, index)),
      );
      const cold = await measure('hub.instances.first-materialization', () =>
        employeeInstances(member.request('/api/v1/employee-instances')),
      );
      expect(
        cold.body.instances.map(({ id }: { id: string }) => id).sort(),
      ).toEqual([...ids, ...missing].sort());
      const revisions = await member.db`select instance_id,revision,operation
        from allrice_employee_instance_revisions
        where instance_id=any(${member.db.array(missing)}::uuid[]) order by instance_id`;
      expect(revisions).toEqual(
        [...missing].sort().map((id) => ({
          instance_id: id,
          revision: 1,
          operation: 'create',
        })),
      );
      for (const counts of reports) {
        expect(counts.inserts, counts.label).toBe(0);
        expect(counts.queries, counts.label).toBe(reports[0]?.queries);
      }
      expect(cold.counts.inserts).toBe(2);
    });
  },
);
