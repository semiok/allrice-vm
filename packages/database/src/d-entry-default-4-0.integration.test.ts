import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DefaultPartnerProfile,
  hasDEntryPersonRelease,
  selectDEntryGeneration,
} from '@allrice/contracts';
import * as client from './core/client.ts';
import { createDEntryCutoverGateStore } from './d-entry-account-cutover.ts';
import {
  createDEntryFirstEmployee,
  isDEntryFirstEmployee,
} from './d-entry-account-workbench.ts';
import {
  assertDEntryAccountBrowserRelease,
  dEntryReleasePolicyKey,
  getDEntryPersonRollout,
  hasDEntryEligibleRelease,
  readDEntryReleasePolicy,
  readPersonVmDiskPreparationRoster,
  readPersonVmDiskPreparationTarget,
  updateDEntryPersonRollout,
  updateDEntryReleasePolicy,
} from './d-entry-release-policy.ts';
import {
  findDEntryEmployee,
  prepareDEntryEntryAssignments,
} from './d-entry.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';
import {
  createEmployee,
  manageEmployeeAssignments,
} from './employees/employeehub.ts';
import { EmployeeInstanceError } from './employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  login,
  revokeSession,
} from './identity.ts';
import {
  createManagedOrganization,
  importOrganizationPeople,
  listOrganizationPeople,
  setOrganizationAccountStatus,
} from './organization-administration.ts';
import { authorizeFixturePlatformAdministrator } from './platform-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite(
  '4.2 default rollout policy, migration 0280, wake trigger, and O(1) SQL',
  () => {
    let fixture: Awaited<
      ReturnType<typeof createRuntimeFixtureDatabase>
    > | null = null;

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fixture?.close();
      fixture = null;
    });

    async function bootstrapPlatformAdmin(
      db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
    ) {
      const adminPrincipal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: 'allrice-platform',
          organizationName: 'Platform',
          workspaceSlug: 'default',
          workspaceName: 'Default',
          email: `platform-admin-${randomUUID()}@example.test`,
          displayName: 'Platform Admin',
          role: 'member',
        },
        db,
      );
      await authorizeFixturePlatformAdministrator(db, adminPrincipal.user.id);
      const adminSession = await createSession(adminPrincipal.user.id);
      const adminContext = await authenticateSession(adminSession.token);
      if (!adminContext) throw Error('missing platform admin context');
      return { adminPrincipal, adminContext };
    }

    async function openAccountCutover(
      db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
    ) {
      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '42',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);
    }

    it('admits brand-new org members directly to 4.2 and creates Xiao A with zero allowlist, while preserving tenant and revocation isolation', async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      const { db } = fixture;
      vi.spyOn(client, 'getDatabase').mockReturnValue(db);
      await openAccountCutover(db);
      const { adminPrincipal, adminContext } = await bootstrapPlatformAdmin(db);

      const orgA = await createManagedOrganization(adminContext, {
        name: '新组织 A',
      });
      const orgB = await createManagedOrganization(adminContext, {
        name: '新组织 B',
      });
      const usernameA = `colleague-a-${randomUUID().slice(0, 8)}`;
      const usernameB = `colleague-b-${randomUUID().slice(0, 8)}`;
      const importedA = await importOrganizationPeople(
        adminContext,
        orgA.organizationId,
        { people: [{ username: usernameA, displayName: '同事甲' }] },
      );
      const importedB = await importOrganizationPeople(
        adminContext,
        orgB.organizationId,
        { people: [{ username: usernameB, displayName: '同事乙' }] },
      );
      const personA = importedA.created[0]!;
      const personB = importedB.created[0]!;

      // Confirm zero allowlist rows exist in allrice_settings.
      expect(
        await db`select id from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}`,
      ).toEqual([]);
      const defaultPolicy = await readDEntryReleasePolicy();
      expect(defaultPolicy).toEqual({
        revision: 'unpublished',
        defaultGeneration: '4.0',
        selections: [],
      });
      expect(
        hasDEntryPersonRelease(defaultPolicy, {
          organizationId: orgA.organizationId,
          personId: personA.userId,
        }),
      ).toBe(true);
      expect(
        selectDEntryGeneration(defaultPolicy, {
          organizationId: orgA.organizationId,
          personId: personA.userId,
          workspaceId: orgA.defaultWorkspaceId,
          employeeInstanceId: randomUUID(),
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
          threadId: null,
        }),
      ).toBe('4.0');

      // Admin rollout inspection reports enabled=true and forbids fake-disabling via allowlist under default 4.0.
      expect(
        await getDEntryPersonRollout(adminContext, {
          organizationId: orgA.organizationId,
          personId: personA.userId,
        }),
      ).toEqual({
        organizationId: orgA.organizationId,
        personId: personA.userId,
        enabled: true,
        revision: 'unpublished',
      });
      await expect(
        updateDEntryPersonRollout(adminContext, {
          organizationId: orgA.organizationId,
          personId: personA.userId,
          enabled: false,
          expectedRevision: 'unpublished',
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      // Platform control-plane organization (allrice-platform) is NEVER admitted to 4.0/4.2 even under defaultGeneration='4.0'.
      const signal = new AbortController().signal;
      await expect(
        hasDEntryEligibleRelease(defaultPolicy, {
          organizationId: adminPrincipal.organizationId,
          personId: adminPrincipal.user.id,
        }),
      ).resolves.toBe(false);
      await expect(findDEntryEmployee(adminContext)).resolves.toBeNull();
      await expect(
        isDEntryFirstEmployee(adminContext, adminPrincipal.workspaceId),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        prepareDEntryEntryAssignments(adminContext),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        assertDEntryAccountBrowserRelease(
          { ...adminContext, workspaceId: adminPrincipal.workspaceId },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      // Disk preparation roster filters in PG: 0-employee users and platform admin are NOT included.
      const emptyRoster = (
        await readPersonVmDiskPreparationRoster(signal)
      ).page(0, 100);
      expect(emptyRoster.personIds).not.toContain(personA.userId.toLowerCase());
      expect(emptyRoster.personIds).not.toContain(personB.userId.toLowerCase());
      expect(emptyRoster.personIds).not.toContain(
        adminPrincipal.user.id.toLowerCase(),
      );

      // New colleague logs in and initializes default employee 小 A on a ready account host.
      const signedA = await login({
        username: usernameA,
        password: `${usernameA}@123`,
      });
      const signedB = await login({
        username: usernameB,
        password: `${usernameB}@123`,
      });
      const contextA = (await authenticateSession(signedA.session.token))!;
      const contextB = (await authenticateSession(signedB.session.token))!;

      await expect(
        isDEntryFirstEmployee(contextA, orgA.defaultWorkspaceId),
      ).resolves.toBe(true);
      // Cross-tenant isolation: member B cannot touch org A's workspace.
      await expect(
        isDEntryFirstEmployee(contextB, orgA.defaultWorkspaceId),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        isDEntryFirstEmployee(
          { ...contextB, organizationId: orgA.organizationId },
          orgA.defaultWorkspaceId,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      const host = {
        organizationId: orgA.organizationId,
        personId: personA.userId,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        generation: randomUUID(),
        leaseEpoch: 1,
      };
      const jobId = `ready-${randomUUID()}`;
      await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,verified_web_slot_capacity,egress_receipt)
      values (${personA.userId},${host.vmId},${orgA.organizationId},'running','warm',true,${host.instanceId},1,20,${db.json({ binding: host, bindingId: randomUUID(), gatewayPorts: [18205] })})`;
      await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${personA.userId},${orgA.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},now())`;

      const created = await createDEntryFirstEmployee(
        contextA,
        orgA.defaultWorkspaceId,
        host,
        jobId,
        signal,
      );
      expect(created).toMatchObject({
        mode: 'draft',
        workspaceId: orgA.defaultWorkspaceId,
        employeeInstanceId: expect.any(String),
      });
      const [employee] =
        await db`select profile from allrice_employee_instances where id=${created!.employeeInstanceId}`;
      expect(employee?.profile).toMatchObject({ name: '小 A' });
      expect(
        await db`select id from allrice_chat_sessions where owner_id=${personA.userId}`,
      ).toEqual([]);
      expect(await findDEntryEmployee(contextA)).toEqual({
        workspaceId: orgA.defaultWorkspaceId,
        employeeInstanceId: created!.employeeInstanceId,
      });
      // Cross-tenant findDEntryEmployee still returns null / denies org B.
      expect(
        await findDEntryEmployee({
          ...contextB,
          organizationId: orgA.organizationId,
        }),
      ).toBeNull();

      // While VM is running / native_created=true, personA is NOT in the disk-preparation roster.
      expect(
        (await readPersonVmDiskPreparationRoster(signal)).page(0, 100)
          .personIds,
      ).not.toContain(personA.userId.toLowerCase());
      // When VM is stopped and not yet native_created, personA IS eligible in the PG-filtered roster.
      await db`update person_virtual_machines set phase='stopped',instance_id=null,native_created=false where person_id=${personA.userId}`;
      expect(
        (await readPersonVmDiskPreparationRoster(signal)).page(0, 100)
          .personIds,
      ).toContain(personA.userId.toLowerCase());

      // Revoking login session or disabling the account immediately revokes access under default 4.0.
      await revokeSession(signedA.session.token);
      expect(await findDEntryEmployee(contextA)).toBeNull();

      const listedPeople = await listOrganizationPeople(
        adminContext,
        orgA.organizationId,
      );
      const personARecord = listedPeople.people.find(
        (item) => item.userId === personA.userId,
      )!;
      await setOrganizationAccountStatus(
        adminContext,
        orgA.organizationId,
        personA.userId,
        { active: false, expectedVersion: personARecord.version },
      );
      expect(
        (await readPersonVmDiskPreparationRoster(signal)).page(0, 100)
          .personIds,
      ).not.toContain(personA.userId.toLowerCase());
      expect(
        await readPersonVmDiskPreparationTarget(personA.userId, signal),
      ).toBeNull();
    }, 60_000);

    it('migrates persisted 3.x policy idempotently in 0280 without revoking wakes and enforces fail-closed wake trigger transitions', async () => {
      fixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        throughMigration: '0279_d_entry_concurrency_indexes.sql',
      });
      const { db } = fixture;
      vi.spyOn(client, 'getDatabase').mockReturnValue(db);
      const { adminContext } = await bootstrapPlatformAdmin(db);
      const org = await createManagedOrganization(adminContext, {
        name: '迁移测试组织',
      });
      const u1 = `mig-u1-${randomUUID().slice(0, 8)}`;
      const u2 = `mig-u2-${randomUUID().slice(0, 8)}`;
      const imported = await importOrganizationPeople(
        adminContext,
        org.organizationId,
        {
          people: [
            { username: u1, displayName: '已白名单用户' },
            { username: u2, displayName: '未白名单用户' },
          ],
        },
      );
      const person1 = imported.created[0]!.userId;
      const person2 = imported.created[1]!.userId;

      // Seed a legacy 3.x policy with a revision longer than 128 chars (valid per DEntryRolloutPolicySchema) and only person1 selected.
      const longRevision = 'r'.repeat(140);
      await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: longRevision,
        defaultGeneration: '3.x',
        selections: [{ organizationId: org.organizationId, personId: person1 }],
      })})`;

      const vmId = randomUUID();
      await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,lease_epoch)
      values (${person1},${vmId},${org.organizationId},'stopped','warm',true,1)`;

      const insertWake = async () => {
        const planId = randomUUID();
        const instanceId = randomUUID();
        const receiptId = randomUUID();
        await db`delete from person_vm_scheduled_wakes where person_id=${person1}`;
        await db`insert into person_vm_scheduled_wakes
        (person_id,organization_id,vm_id,instance_id,lease_epoch,plan_id,receipt_ids,target_at,wake_at,state)
        values (${person1},${org.organizationId},${vmId},${instanceId},1,${planId},array[${receiptId}]::uuid[],now()+interval '2 hours',now()+interval '1 hour','waiting')`;
        return planId;
      };
      const readWake = async () => {
        const [row] = await db<
          { revoked_at: Date | null; state: string; reason: string | null }[]
        >`select revoked_at,state,reason from person_vm_scheduled_wakes where person_id=${person1}`;
        return row!;
      };

      await insertWake();
      const sql0280 = await readFile(
        new URL('../migrations/0280_d_entry_default_4_0.sql', import.meta.url),
        'utf8',
      );
      // Run migration 0280 twice to verify strict idempotency without arbitrary revision truncation.
      await db.unsafe(sql0280);
      const afterFirst = await readDEntryReleasePolicy();
      expect(afterFirst.defaultGeneration).toBe('4.0');
      expect(afterFirst.revision).toBe(`migrated-0280:${longRevision}`);
      expect(
        hasDEntryPersonRelease(afterFirst, {
          organizationId: org.organizationId,
          personId: person2,
        }),
      ).toBe(true);
      expect((await readWake()).revoked_at).toBeNull();

      await db.unsafe(sql0280);
      expect(await readDEntryReleasePolicy()).toEqual(afterFirst);
      expect((await readWake()).revoked_at).toBeNull();

      // 1) DELETE stored policy falls back to default 4.0 -> wake preserved.
      await db`delete from allrice_settings where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      expect((await readWake()).revoked_at).toBeNull();

      // 2) From absent row (default 4.0), INSERT of 3.x without person1 -> revokes wake.
      await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'downgrade-insert-3x',
        defaultGeneration: '3.x',
        selections: [],
      })})`;
      expect((await readWake()).revoked_at).not.toBeNull();
      expect((await readWake()).reason).toBe('STALE_PLAN');

      // 3) UPDATE from 3.x to 4.0 -> preserves wake.
      await insertWake();
      await updateDEntryReleasePolicy(adminContext, {
        revision: 'upgrade-to-4',
        defaultGeneration: '4.0',
        selections: [],
      });
      expect((await readWake()).revoked_at).toBeNull();

      // 4) UPDATE from 4.0 to corrupt JSON (extra unknown key) -> fails closed and revokes wake.
      await db`update allrice_settings
      set value=${db.json({
        revision: 'bad',
        defaultGeneration: '4.0',
        selections: [],
        unexpected: true,
      })}
      where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      expect((await readWake()).revoked_at).not.toBeNull();

      // 5) From absent row, INSERT of invalid selection shape -> fails closed and revokes wake.
      await db`delete from allrice_settings where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      await insertWake();
      await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'bad-selection',
        defaultGeneration: '4.0',
        selections: ['not-an-object'],
      })})`;
      expect((await readWake()).revoked_at).not.toBeNull();

      // 5b) Non-UUID selection strings in a 4.0 policy MUST fail closed (matching DEntryRolloutPolicySchema) and revoke wake.
      await db`delete from allrice_settings where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      await insertWake();
      await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'non-uuid-selection',
        defaultGeneration: '4.0',
        selections: [{ organizationId: 'not-a-uuid', personId: person1 }],
      })})`;
      expect((await readWake()).revoked_at).not.toBeNull();

      // 5c) Case-insensitive duplicate selections in a 4.0 policy MUST fail closed and revoke wake.
      await db`delete from allrice_settings where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      await insertWake();
      await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'duplicate-selection',
        defaultGeneration: '4.0',
        selections: [
          { organizationId: org.organizationId, personId: person1 },
          {
            organizationId: org.organizationId.toUpperCase(),
            personId: person1.toUpperCase(),
          },
        ],
      })})`;
      expect((await readWake()).revoked_at).not.toBeNull();

      // 6) Unrelated setting INSERT/UPDATE/DELETE does not disturb wake.
      await db`delete from allrice_settings where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      await insertWake();
      await db`insert into allrice_settings(scope_type,key,value)
      values('system','unrelated_setting_key','{"ok":true}'::jsonb)`;
      await db`delete from allrice_settings where scope_type='system' and key='unrelated_setting_key'`;
      expect((await readWake()).revoked_at).toBeNull();

      // 7) Corrupt pre-existing 3.x rows (extra key, non-UUID selection, or duplicate selection) are NOT auto-mutated by 0280.
      for (const corruptValue of [
        {
          revision: 'corrupt-3x',
          defaultGeneration: '3.x',
          selections: [],
          extra: 'bad',
        },
        {
          revision: 'corrupt-3x-non-uuid',
          defaultGeneration: '3.x',
          selections: [{ organizationId: 'not-a-uuid', personId: person1 }],
        },
        {
          revision: 'corrupt-3x-dup',
          defaultGeneration: '3.x',
          selections: [
            { organizationId: org.organizationId, personId: person1 },
            {
              organizationId: org.organizationId.toUpperCase(),
              personId: person1.toUpperCase(),
            },
          ],
        },
      ]) {
        await db`insert into allrice_settings(scope_type,key,value)
        values('system',${dEntryReleasePolicyKey},${db.json(corruptValue)})
        on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
        await db.unsafe(sql0280);
        await expect(readDEntryReleasePolicy()).rejects.toThrow(
          'D entry published policy is unavailable',
        );
      }
    }, 60_000);

    it('keeps manageEmployeeAssignments strictly O(1) SQL across 1/8/50 members under default 4.0 policy', async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      const { db } = fixture;
      vi.spyOn(client, 'getDatabase').mockReturnValue(db);
      const { adminContext } = await bootstrapPlatformAdmin(db);
      const org = await createManagedOrganization(adminContext, {
        name: 'O(1) 4.0 组织',
      });
      const people = await importOrganizationPeople(
        adminContext,
        org.organizationId,
        {
          people: Array.from({ length: 51 }, (_, index) => ({
            username: `o1-member-${index}-${randomUUID().slice(0, 6)}`,
            displayName: `成员 ${index}`,
          })),
        },
      );
      const memberIds = people.created.map((item) => item.userId);
      const firstMemberId = memberIds[0]!;
      const targetMemberIds = memberIds.slice(1);
      await db`update allrice_memberships set role='admin'
      where organization_id=${org.organizationId} and user_id=${firstMemberId}`;
      await authorizeFixturePlatformAdministrator(db, firstMemberId);
      const orgAdmin = (await authenticateSession(
        (await createSession(firstMemberId)).token,
        {
          organizationId: org.organizationId,
          workspaceId: org.defaultWorkspaceId,
        },
      ))!;
      const createdEmployee = await createEmployee(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        name: 'O(1) 验收员工',
        description: '验证默认 4.0 下批量分配 O(1) SQL 预算',
        partnerProfile: DefaultPartnerProfile,
      });

      // Clear orgAdmin's auto-created assignment so 1, 8, and 50 all measure pure new-member grants.
      await manageEmployeeAssignments(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        employeeId: createdEmployee.employeeId,
        userIds: [],
      });

      // Ensure default 4.0 policy is active (no stored policy row).
      expect((await readDEntryReleasePolicy()).defaultGeneration).toBe('4.0');

      let counting = false;
      let queryCount = 0;
      const previousDebug = db.options.debug;
      db.options.debug = () => {
        if (counting) queryCount += 1;
      };
      const counts: Record<number, number> = {};
      try {
        for (const size of [1, 8, 50]) {
          const subset = targetMemberIds.slice(0, size);
          queryCount = 0;
          counting = true;
          try {
            await manageEmployeeAssignments(orgAdmin, {
              workspaceId: org.defaultWorkspaceId,
              employeeId: createdEmployee.employeeId,
              userIds: subset,
            });
          } finally {
            counting = false;
          }
          counts[size] = queryCount;
          await manageEmployeeAssignments(orgAdmin, {
            workspaceId: org.defaultWorkspaceId,
            employeeId: createdEmployee.employeeId,
            userIds: [],
          });
        }
      } finally {
        db.options.debug = previousDebug;
      }

      expect(counts[50]).toBe(counts[1]);
      expect(counts[8]).toBe(counts[1]);
      expect(counts[50]).toBeLessThanOrEqual(45);
    }, 60_000);

    it('enforces deterministic write-gate batch lock contention and 3.x->4.0 rollout capacity gates under real PostgreSQL', async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      const { db } = fixture;
      vi.spyOn(client, 'getDatabase').mockReturnValue(db);
      const { adminContext } = await bootstrapPlatformAdmin(db);
      const org = await createManagedOrganization(adminContext, {
        name: '并发锁序与容量门禁组织',
      });
      const people = await importOrganizationPeople(
        adminContext,
        org.organizationId,
        {
          people: [
            {
              username: `lock-admin-${randomUUID().slice(0, 6)}`,
              displayName: '管理员',
            },
            {
              username: `lock-u1-${randomUUID().slice(0, 6)}`,
              displayName: '成员一',
            },
            {
              username: `lock-u2-${randomUUID().slice(0, 6)}`,
              displayName: '成员二',
            },
          ],
        },
      );
      const [orgAdminId, member1Id, member2Id] = people.created.map(
        (item) => item.userId,
      ) as [string, string, string];
      await db`update allrice_memberships set role='admin'
      where organization_id=${org.organizationId} and user_id=${orgAdminId}`;
      await authorizeFixturePlatformAdministrator(db, orgAdminId);
      const orgAdmin = (await authenticateSession(
        (await createSession(orgAdminId)).token,
        {
          organizationId: org.organizationId,
          workspaceId: org.defaultWorkspaceId,
        },
      ))!;
      const emp1 = await createEmployee(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        name: '锁序员工 1',
        description: '验证 NOWAIT 行锁与咨询锁',
        partnerProfile: DefaultPartnerProfile,
      });
      const emp2 = await createEmployee(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        name: '锁序员工 2',
        description: '验证 3.x -> 4.0 扩容门禁',
        partnerProfile: DefaultPartnerProfile,
      });

      // Helper: hold a transaction open on an independent reserved connection until released.
      const withHeldLock = async (
        lockFn: (conn: Awaited<ReturnType<typeof db.reserve>>) => Promise<void>,
        during: () => Promise<void>,
      ) => {
        const conn = await db.reserve();
        let locked!: () => void;
        let release!: () => void;
        const lockAcquired = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holder = (async () => {
          await conn`begin`;
          try {
            await lockFn(conn);
            locked();
            await gate;
          } finally {
            await conn`rollback`;
            conn.release();
          }
        })();
        await lockAcquired;
        try {
          await during();
        } finally {
          release();
          await holder;
        }
      };

      // (a) Interleaved user-row FOR NO KEY UPDATE contention -> EmployeeAccessBusyError (no deadlock).
      await withHeldLock(
        async (conn) => {
          await conn`select id from allrice_users where id=${member2Id} for no key update`;
        },
        async () => {
          await expect(
            manageEmployeeAssignments(orgAdmin, {
              workspaceId: org.defaultWorkspaceId,
              employeeId: emp1.employeeId,
              userIds: [member1Id, member2Id],
            }),
          ).rejects.toBeInstanceOf(EmployeeAccessBusyError);
        },
      );

      // (b) Interleaved exclusive person-vm advisory lock contention -> EmployeeAccessBusyError via ordered pg_try_advisory_xact_lock_shared.
      await withHeldLock(
        async (conn) => {
          await conn`select pg_advisory_xact_lock(hashtextextended('person-vm:' || ${member1Id.toLowerCase()}, 0))`;
        },
        async () => {
          await expect(
            manageEmployeeAssignments(orgAdmin, {
              workspaceId: org.defaultWorkspaceId,
              employeeId: emp1.employeeId,
              userIds: [member1Id, member2Id],
            }),
          ).rejects.toBeInstanceOf(EmployeeAccessBusyError);
        },
      );

      // After locks are released, the exact same batch assignment commits cleanly.
      await manageEmployeeAssignments(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        employeeId: emp1.employeeId,
        userIds: [member1Id, member2Id],
      });

      // (c) Upgrading 3.x -> 4.0 enforces assertNativeWebRolloutCapacity even for disabled users.
      await updateDEntryReleasePolicy(adminContext, {
        revision: 'rollback-to-3x-for-capacity-test',
        defaultGeneration: '3.x',
        selections: [],
      });
      await manageEmployeeAssignments(orgAdmin, {
        workspaceId: org.defaultWorkspaceId,
        employeeId: emp2.employeeId,
        userIds: [member1Id],
      });
      await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,lease_epoch,verified_web_slot_capacity)
      values (${member1Id},${randomUUID()},${org.organizationId},'stopped','warm',false,1,1)`;
      await db`update allrice_users set status='disabled' where id=${member1Id}`;
      let upgradeError: unknown;
      try {
        await updateDEntryReleasePolicy(adminContext, {
          revision: 'attempt-over-capacity-4-0',
          defaultGeneration: '4.0',
          selections: [],
        });
      } catch (error) {
        upgradeError = error;
      }
      expect(upgradeError).toBeInstanceOf(EmployeeInstanceError);
      expect(upgradeError).toMatchObject({ code: 'employee_port_slots_full' });
    }, 60_000);
  },
);
