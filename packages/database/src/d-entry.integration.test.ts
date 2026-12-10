import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { prepareDEntryEntryAssignments } from './d-entry.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employees/employee-config.ts';
import { ensureGeneralEmployeeInstances } from './employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  revokeSession,
} from './identity.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'prepareDEntryEntryAssignments PostgreSQL concurrency and isolation',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);

    afterAll(async () => {
      try {
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
      }
    }, 30_000);

    async function account(released = true) {
      const { db } = fixture;
      const slug = randomUUID().slice(0, 8);
      const principal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: `dentry-conc-${slug}`,
          organizationName: `DEntry concurrency org ${slug}`,
          workspaceSlug: `ws-${slug}`,
          workspaceName: `DEntry concurrency workspace ${slug}`,
          email: `dentry-conc-${slug}@example.test`,
          displayName: `DEntry concurrency user ${slug}`,
          role: 'member',
        },
        db,
      );
      const login = await createSession(principal.user.id);
      const context = await authenticateSession(login.token, {
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
      });
      if (!context) throw Error('Fixture login unavailable');
      if (released) {
        await db`delete from allrice_settings
          where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
        await db`insert into allrice_settings(scope_type,key,value)
          values ('system',${dEntryReleasePolicyKey},${db.json({
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [
              {
                organizationId: principal.organizationId,
                personId: principal.user.id,
              },
            ],
          })})`;
      }
      return {
        db,
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
        userId: principal.user.id,
        token: login.token,
        context,
      };
    }

    async function seedAssignment(
      member: Awaited<ReturnType<typeof account>>,
      index: number,
    ) {
      const { db, organizationId, workspaceId, userId } = member;
      const id = randomUUID();
      const employeeId = randomUUID();
      const versionId = randomUUID();
      const manifest = employeeManifest({
        key: `fixture-dentry-${index}-${employeeId.slice(0, 6)}`,
        name: `DEntry concurrent fixture ${index}`,
        description: 'Concurrent cold materialization fixture',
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

    async function runAtWriteGate<T>(
      table:
        'allrice_employee_instances' | 'allrice_employee_instance_revisions',
      expectedWaiters: number,
      launch: () => Promise<T>,
    ): Promise<T> {
      const { db } = fixture;
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let notifyPid!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        notifyPid = resolve;
      });
      const locker = db.begin(async (tx) => {
        if (table === 'allrice_employee_instances') {
          await tx`lock table allrice_employee_instances in share mode`;
        } else {
          await tx`lock table allrice_employee_instance_revisions in share mode`;
        }
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyPid(row!.pid);
        await wait;
      });
      const pid = await Promise.race([
        held,
        locker.then(() => {
          throw Error('Fixture share lock closed early');
        }),
      ]);
      const running = launch();
      void running.catch(() => {});
      let released = false;
      try {
        await expect
          .poll(
            async () => {
              const [row] = await db<
                { count: number }[]
              >`select count(*)::int count
                from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))`;
              return row?.count ?? 0;
            },
            { timeout: 10_000, interval: 10 },
          )
          .toBeGreaterThanOrEqual(expectedWaiters);
        released = true;
      } finally {
        release();
        await locker;
        if (!released) await Promise.allSettled([running]);
      }
      return running;
    }

    it('materializes cold and partial assignments across 6-way prepareDEntryEntryAssignments x ensureGeneralEmployeeInstances without 23505 or 40P01', async () => {
      for (let round = 0; round < 10; round++) {
        const member = await account();
        const { db, context, organizationId, workspaceId, userId } = member;
        const partialIds = [
          await seedAssignment(member, 0),
          await seedAssignment(member, 1),
        ];
        const coldIds = [
          await seedAssignment(member, 2),
          await seedAssignment(member, 3),
          await seedAssignment(member, 4),
        ];
        const allIds = [...partialIds, ...coldIds].sort();
        await db`insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
          select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
          from allrice_employee_assignments
          where id=any(${db.array(partialIds)}::uuid[])`;

        // Alternate queue order and cold/mixed cohorts so both race directions
        // collide head-on at the allrice_employee_instances write gate.
        const selection = await runAtWriteGate(
          'allrice_employee_instances',
          6,
          async () => {
            const hubCall = () =>
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              );
            if (round % 2 === 0) {
              const [, picked] = await Promise.all([
                hubCall(),
                prepareDEntryEntryAssignments(context),
                hubCall(),
                hubCall(),
                hubCall(),
                hubCall(),
              ]);
              return picked;
            }
            const [picked] = await Promise.all([
              prepareDEntryEntryAssignments(context),
              hubCall(),
              hubCall(),
              hubCall(),
              hubCall(),
              hubCall(),
            ]);
            return picked;
          },
        );

        expect(selection).not.toBeNull();
        expect(selection?.workspaceId).toBe(workspaceId);
        expect(allIds).toContain(selection?.employeeInstanceId);

        const storedInstances = await db<
          { id: string; assignment_id: string; kind: string }[]
        >`select id,assignment_id,kind from allrice_employee_instances
          where organization_id=${organizationId} and workspace_id=${workspaceId}
            and owner_id=${userId} order by id`;
        expect(storedInstances).toEqual(
          allIds.map((id) => ({ id, assignment_id: id, kind: 'general' })),
        );

        const storedRevisions = await db<
          { instance_id: string; revision: number; operation: string }[]
        >`select instance_id,revision,operation from allrice_employee_instance_revisions
          where instance_id=any(${db.array(allIds)}::uuid[])
          order by instance_id,revision`;
        expect(storedRevisions).toEqual(
          allIds.map((id) => ({
            instance_id: id,
            revision: 1,
            operation: 'create',
          })),
        );
      }
    }, 30_000);

    it('inserts missing revision 1 in deterministic id order across 6-way partial-only concurrency without 40P01 or 23505', async () => {
      for (let round = 0; round < 5; round++) {
        const member = await account();
        const { db, context, workspaceId } = member;
        const allIds = (
          await Promise.all([
            seedAssignment(member, 0),
            seedAssignment(member, 1),
            seedAssignment(member, 2),
            seedAssignment(member, 3),
            seedAssignment(member, 4),
            seedAssignment(member, 5),
          ])
        ).sort();
        await db`insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
          select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
          from allrice_employee_assignments
          where id=any(${db.array(allIds)}::uuid[])`;

        const [selection] = await runAtWriteGate(
          'allrice_employee_instance_revisions',
          6,
          () =>
            Promise.all([
              prepareDEntryEntryAssignments(context),
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              ),
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              ),
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              ),
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              ),
              db.begin((tx) =>
                ensureGeneralEmployeeInstances(tx, allIds, context),
              ),
            ]),
        );

        expect(selection).not.toBeNull();
        expect(selection?.workspaceId).toBe(workspaceId);
        expect(allIds).toContain(selection?.employeeInstanceId);

        const storedRevisions = await db<
          { instance_id: string; revision: number; operation: string }[]
        >`select instance_id,revision,operation from allrice_employee_instance_revisions
          where instance_id=any(${db.array(allIds)}::uuid[])
          order by instance_id,revision`;
        expect(storedRevisions).toEqual(
          allIds.map((id) => ({
            instance_id: id,
            revision: 1,
            operation: 'create',
          })),
        );
      }
    }, 30_000);

    it('preserves tenant, archived, inactive, revocation boundaries and O(1) SQL budget', async () => {
      const memberA = await account(true);
      const memberB = await account(false);
      const { db } = memberA;
      const activeId = await seedAssignment(memberA, 0);
      const inactiveId = await seedAssignment(memberA, 1);
      const archivedId = await seedAssignment(memberA, 2);
      await db`update allrice_employee_assignments set active=false where id=${inactiveId}`;
      await db`insert into allrice_employee_instances
        (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,archived_at)
        select id,organization_id,workspace_id,user_id,id,'general',employee_version_id,clock_timestamp()
        from allrice_employee_assignments where id=${archivedId}`;
      await db`insert into allrice_employee_instance_revisions(instance_id,revision,profile,operation)
        values (${archivedId},1,'{}'::jsonb,'create')`;

      // Unreleased / cross-tenant caller cannot materialize member A's assignments.
      await expect(
        prepareDEntryEntryAssignments({
          ...memberB.context,
          organizationId: memberA.organizationId,
          workspaceId: memberA.workspaceId,
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(
        await db`select id from allrice_employee_instances where id=${activeId}`,
      ).toHaveLength(0);

      // Member A materializes only its active non-archived assignment in O(1) SQL.
      const previousDebug = db.options.debug;
      const connections = new Set<number>();
      let statements = 0;
      db.options.debug = (connection) => {
        connections.add(connection);
        statements++;
      };
      let selected: Awaited<ReturnType<typeof prepareDEntryEntryAssignments>>;
      try {
        selected = await prepareDEntryEntryAssignments(memberA.context);
      } finally {
        db.options.debug = previousDebug;
      }
      expect(selected).toEqual({
        workspaceId: memberA.workspaceId,
        employeeInstanceId: activeId,
      });
      expect(statements).toBeLessThanOrEqual(12);
      expect(connections.size).toBe(1);
      expect(
        await db`select id from allrice_employee_instances where id=${inactiveId}`,
      ).toHaveLength(0);

      // Revoked session is strictly rejected.
      await revokeSession(memberA.token);
      await expect(
        prepareDEntryEntryAssignments(memberA.context),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    }, 30_000);
  },
);
