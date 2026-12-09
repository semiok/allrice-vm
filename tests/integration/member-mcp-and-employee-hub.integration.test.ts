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
  PATCH as changeConnection,
  POST as connect,
} from '../../apps/web/app/api/v1/connections/route';
import { GET as folderHistory } from '../../apps/web/app/api/v1/automations/[id]/folder-events/route';
import { GET as preferences } from '../../apps/web/app/api/v1/me/preferences/route';
import { PATCH as workAutomation } from '../../apps/web/app/api/v1/me/work-automation/route';
import { GET as employees } from '../../apps/web/app/api/v1/employees/route';
import { GET as employeeInstances } from '../../apps/web/app/api/v1/employee-instances/route';
import { GET as workspace } from '../../apps/web/app/api/v1/workspace/route';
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
    type TestTransaction = Parameters<
      Parameters<typeof fixture.db.begin>[1]
    >[0];
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', 'a1'.repeat(32));
      vi.stubEnv('ALLRICE_EMPLOYEE_PORTAL_HOSTS', 'member.example.test');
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
        method = 'POST',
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
          ...(body && { method, body: JSON.stringify(body) }),
        });
      };
      return { db, context, userId, organizationId, workspaceId, request };
    }

    async function duringDatabaseWait(
      lock: (sql: TestTransaction) => PromiseLike<unknown>,
      read: () => Promise<Response>,
      change: () => PromiseLike<unknown>,
    ) {
      const { db } = fixture;
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        locked = resolve;
      });
      const locker = db.begin(async (tx) => {
        await lock(tx);
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        locked(row!.pid);
        await wait;
      });
      const pid = await Promise.race([
        held,
        locker.then(() => {
          throw Error('Fixture lock closed early');
        }),
      ]);
      const running = read();
      try {
        await expect
          .poll(async () => {
            const [row] = await db`select exists(
            select 1 from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))
          ) as blocked`;
            return row?.blocked;
          })
          .toBe(true);
        await change();
      } finally {
        release();
        await locker;
      }
      return running;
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
          (statement.startsWith('with authorized as (') ||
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
        connectionListStatements: queries.filter(
          (value) =>
            (value.startsWith('with authorized as (') &&
              !value.includes('and c.binding_id=')) ||
            value.startsWith(
              'select binding_id from allrice_mcp_binding_config where transport',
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
          () => connections(member.request('/api/v1/connections?view=visible')),
          size === 32,
        );
        const rows = McpConnectionSchema.array().parse(body.connections);
        expect(rows.map(({ id }) => id)).toEqual([...expectedIds].sort());
        expect(counts.lockingStatements).toBe(0);
        expect(counts.connections).toBe(1);
        expect(body.nextCursor).toBeNull();
        samples.push(counts.queries);
      }
      expect(samples).toEqual(Array(5).fill(samples[0]));
      expect(samples[0]).toBeLessThanOrEqual(6);

      await member.db`update allrice_connector_bindings set enabled=false where id=${expectedIds[0]!}`;
      expectedIds.push((await seedConnection(member, 32)).id);
      const first = await connections(
        member.request('/api/v1/connections?view=visible'),
      );
      const firstPage = await first.json();
      expect(firstPage.connections).toHaveLength(32);
      const second = await connections(
        member.request(
          `/api/v1/connections?view=visible&afterId=${firstPage.nextCursor}`,
        ),
      );
      const secondPage = await second.json();
      expect(secondPage.nextCursor).toBeNull();
      expect(
        [
          ...McpConnectionSchema.array().parse(firstPage.connections),
          ...McpConnectionSchema.array().parse(secondPage.connections),
        ].map(({ id }) => id),
      ).toEqual([...expectedIds].sort());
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
        expect(counts.connectionListStatements).toBe(0);
        expect(counts.connections).toBeLessThanOrEqual(2);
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
      const deniedTenant = await connections(
        member.request('/api/v1/connections', undefined, {
          'x-allrice-organization-id': randomUUID(),
        }),
      );
      expect(deniedTenant.status).toBe(403);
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

    it('rejects a revoked MCP login after a real workspace writer wait', async () => {
      const member = await account();
      const { db, workspaceId, context } = member;
      let unlock!: () => void;
      const wait = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      let sharePid!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        sharePid = resolve;
      });
      const locker = db.begin(async (tx) => {
        const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() pid`;
        await tx`select id from allrice_workspaces where id=${workspaceId} for update`;
        sharePid(row!.pid);
        await wait;
      });
      const pid = await held;
      const running = connect(
        member.request('/api/v1/connections', {
          appId: 'github',
          workspaceId,
          method: 'token',
          bearerToken: 'fixture-revoked-token',
        }),
      );
      try {
        await expect
          .poll(async () => {
            const [row] = await db`select exists(
            select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))
          ) as blocked`;
            return row?.blocked;
          })
          .toBe(true);
        await db`update allrice_sessions set revoked_at=clock_timestamp()
          where id=${context.sessionId}`;
      } finally {
        unlock();
        await locker;
      }
      expect((await running).status).toBe(403);
      expect(
        await db`select binding_id from allrice_mcp_binding_config
        where workspace_id=${workspaceId}`,
      ).toHaveLength(0);
    }, 15_000);

    it('rolls back a connector credential change when the login expires during the binding update', async () => {
      const member = await account();
      const { db, workspaceId, context } = member;
      const connection = await seedConnection(member, 0);
      await db`update allrice_sessions set expires_at=clock_timestamp()+interval '5 seconds' where id=${context.sessionId}`;
      const response = await duringDatabaseWait(
        (tx) =>
          tx`select id from allrice_connector_bindings where id=${connection.id} for update`,
        () =>
          changeConnection(
            member.request(
              '/api/v1/connections',
              {
                action: 'credential',
                workspaceId,
                connectionId: connection.id,
                bearerToken: 'fixture-expired-token',
              },
              {},
              'PATCH',
            ),
          ),
        async () => {
          await expect
            .poll(
              async () => {
                const [row] =
                  await db`select expires_at<=clock_timestamp() as expired from allrice_sessions where id=${context.sessionId}`;
                return row?.expired;
              },
              { timeout: 7_000 },
            )
            .toBe(true);
        },
      );
      expect(response.status).toBe(403);
      expect(
        await db`select revision,auth_kind from allrice_mcp_binding_config where binding_id=${connection.id}`,
      ).toEqual([{ revision: connection.revision, auth_kind: 'none' }]);
    }, 15_000);

    it('rejects a stale settings login on real routes and denies historical folder paths after target membership loss', async () => {
      const member = await account();
      const { db, organizationId, workspaceId, userId } = member;
      const expected = {
        'x-allrice-settings-scope': '1',
        'x-allrice-expected-viewer-id': userId,
        'x-allrice-expected-session-id': randomUUID(),
      };
      expect(
        (
          await preferences(
            member.request('/api/v1/me/preferences', undefined, expected),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await workAutomation(
            member.request(
              '/api/v1/me/work-automation',
              { expectedRevision: 0, capability: 'cloud', enabled: false },
              expected,
              'PATCH',
            ),
          )
        ).status,
      ).toBe(401);
      expect(
        await db`select user_id from allrice_member_work_automation where user_id=${userId}`,
      ).toHaveLength(0);
      const assignment = await seedAssignment(member, 0);
      const rule = randomUUID(),
        device = randomUUID(),
        grant = randomUUID();
      await db`insert into allrice_automations
        (id,organization_id,workspace_id,owner_id,name,prompt,trigger_type,folder,status,conversation_mode,employee_assignment_id)
        values(${rule},${organizationId},${workspaceId},${userId},'Fixture rule','Check CSV','folder','{}',
          'enabled','new_each_run',${assignment})`;
      await db`insert into allrice_automation_folder_events
        (id,organization_id,workspace_id,owner_id,automation_id,revision,device_id,folder_grant_id,
         folder_grant_version,path,expected,request_digest,observed_at,reserved_session_id)
        values(${randomUUID()},${organizationId},${workspaceId},${userId},${rule},1,${device},${grant},
          1,'fixture-private-report.csv','{}','fixture',now(),${randomUUID()})`;
      const params = Promise.resolve({ id: rule });
      const path = `/api/v1/automations/${rule}/folder-events`;
      const allowed = await folderHistory(member.request(path), { params });
      expect(allowed.status).toBe(200);
      expect((await allowed.json()).events).toEqual([
        expect.objectContaining({ path: 'fixture-private-report.csv' }),
      ]);
      const removedWhileReading = await duringDatabaseWait(
        (tx) =>
          tx`lock table allrice_automation_folder_events in access exclusive mode`,
        () => folderHistory(member.request(path), { params }),
        () =>
          db`update allrice_automations set deleted_at=clock_timestamp() where id=${rule}`,
      );
      expect(removedWhileReading.status).toBe(403);
      expect(await removedWhileReading.text()).not.toContain(
        'fixture-private-report.csv',
      );
      await db`update allrice_automations set deleted_at=null where id=${rule}`;
      // Legacy history links need to prove the requested workspace even when
      // login can still be resolved in another workspace in the same tenant.
      const otherWorkspace = randomUUID();
      await db`insert into allrice_workspaces(id,organization_id,slug,name)
        values(${otherWorkspace},${organizationId},'second','Second scope')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
        values(${organizationId},${otherWorkspace},${userId},'member')`;
      await db`update allrice_memberships set active=false
        where workspace_id=${workspaceId} and user_id=${userId}`;
      const denied = await folderHistory(
        member.request(path, undefined, {
          'x-allrice-workspace-id': otherWorkspace,
        }),
        { params },
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain('fixture-private-report.csv');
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

    it('denies a warm employee Hub response when its current assignment is withdrawn during projection', async () => {
      const member = await account();
      const id = await seedAssignment(member, 0);
      await ensureGeneralEmployeeInstance(member.db, id);
      const request = () =>
        member.request('/api/v1/employees', undefined, {
          host: 'member.example.test',
        });
      expect((await employees(request())).status).toBe(200);
      const denied = await duringDatabaseWait(
        (tx) => tx`lock table allrice_dsh_skills in access exclusive mode`,
        () => employees(request()),
        () =>
          member.db`update allrice_employee_assignments set active=false where id=${id}`,
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain('Fixture employee 0');
    });

    it('checks workspace assignments again after reading personal preferences', async () => {
      const member = await account();
      const primary = await seedAssignment(member, 0);
      const secondary = await seedAssignment(member, 1);
      await ensureGeneralEmployeeInstance(member.db, primary);
      await ensureGeneralEmployeeInstance(member.db, secondary);
      const request = () =>
        member.request('/api/v1/workspace', undefined, {
          host: 'member.example.test',
        });
      const allowed = await workspace(request());
      expect(allowed.status, await allowed.clone().text()).toBe(200);
      expect((await allowed.json()).workspace.employees).toHaveLength(2);
      const denied = await duringDatabaseWait(
        (tx) =>
          tx`lock table allrice_user_preferences in access exclusive mode`,
        () => workspace(request()),
        () =>
          member.db`update allrice_employee_assignments set active=false where id=${secondary}`,
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain('Fixture employee 1');
    });

    it('denies a workspace preference snapshot revoked during the query with no employee assignments', async () => {
      const member = await account();
      const request = () =>
        member.request('/api/v1/workspace', undefined, {
          host: 'member.example.test',
        });
      const allowed = await workspace(request());
      expect(allowed.status, await allowed.clone().text()).toBe(200);
      expect((await allowed.json()).workspace.employees).toEqual([]);
      const denied = await duringDatabaseWait(
        (tx) =>
          tx`lock table allrice_user_preferences in access exclusive mode`,
        () => workspace(request()),
        () =>
          member.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${member.context.sessionId}`,
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(member.context.sessionId);
    });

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
        expect(counts.queries, counts.label).toBeLessThanOrEqual(20);
        expect(counts.connections, counts.label).toBeLessThanOrEqual(
          member.db.options.max,
        );
      }
      expect(cold.counts.inserts).toBe(2);
    });

    it('serializes concurrent cold Hub reads and completes a partial legacy materialization exactly once', async () => {
      const member = await account();
      const { db } = member;
      const partial = await seedAssignment(member, 0);
      const absent = await seedAssignment(member, 1);
      await db`insert into allrice_employee_instances
        (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
        select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
        from allrice_employee_assignments where id=${partial}`;
      await db`update allrice_memberships set role='viewer' where user_id=${member.userId}`;
      const [hub, list] = await Promise.all([
        employees(member.request('/api/v1/employees')),
        employeeInstances(member.request('/api/v1/employee-instances')),
      ]);
      expect(hub.status).toBe(200);
      expect(list.status).toBe(200);
      expect((await hub.json()).employeeHub.assignments).toHaveLength(2);
      expect((await list.json()).instances).toHaveLength(2);
      const revisions = await db`select instance_id,revision,operation
        from allrice_employee_instance_revisions
        where instance_id=any(${db.array([partial, absent])}::uuid[]) order by instance_id`;
      expect(revisions).toEqual(
        [partial, absent].sort().map((id) => ({
          instance_id: id,
          revision: 1,
          operation: 'create',
        })),
      );
    });
  },
);
