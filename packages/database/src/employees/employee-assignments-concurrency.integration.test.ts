import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DefaultPartnerProfile, type RequestContext } from '@allrice/contracts';
import * as client from '../core/client.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import { seedLegacy3xRolloutPolicy } from '../d-entry-release-policy.fixture.ts';
import { createEmployeeAdministrationFixture } from '../employee-administration.fixture.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../identity.ts';
import {
  createManagedOrganization,
  importOrganizationPeople,
} from '../organization-administration.ts';
import { changeOrganizationAiAssignments } from '../organization-employee-assignments.ts';
import { changeAdminTenantEmployee } from '../tenant-employees.ts';
import {
  createChatSession,
  ensureDefaultEmployee,
} from '../workspace/service.ts';
import {
  assignEmployeeVersion,
  createEmployee,
  EmployeeHubError,
  manageEmployeeAssignments,
  publishEmployeeVersion,
  setDefaultEmployee,
  updateEmployeeStatus,
} from './employeehub.ts';
import { updateEmployeeRelease } from './employee-quality.ts';
import {
  compilePlatformEmployee,
  disablePlatformEmployee,
  publishPlatformEmployee,
  rollbackPlatformEmployee,
  savePlatformEmployeeDraft,
} from './platform-employees.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

integration('employee assignment and default concurrency guarantees', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let adminContext: RequestContext;
  let adminUserId: string;
  let adminEmail: string;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    await seedLegacy3xRolloutPolicy(fixture.db);
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    const bootstrap = await ensureBootstrapPortalPrincipal({
      organizationSlug: 'allrice-platform',
      organizationName: 'Platform',
      workspaceSlug: 'default',
      workspaceName: 'Default',
      email: 'pg-pr3-admin@example.test',
      displayName: 'PG PR3 Admin',
      role: 'admin',
    });
    adminUserId = bootstrap.user.id;
    adminEmail = bootstrap.user.email;
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', adminEmail);
    const session = await createSession(adminUserId);
    adminContext = (await authenticateSession(session.token))!;
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fixture?.close();
  });

  async function authenticateInWorkspace(
    userId: string,
    organizationId: string,
    workspaceId: string,
  ): Promise<RequestContext> {
    const session = await createSession(userId);
    const context = await authenticateSession(session.token, {
      organizationId,
      workspaceId,
    });
    if (!context) throw new Error('fixture_authenticate_failed');
    return context;
  }

  async function seedTenantWorkspace(options?: {
    managed?: boolean;
    organizationId?: string;
    workspaceId?: string;
  }) {
    const organizationId = options?.organizationId ?? randomUUID();
    const workspaceId = options?.workspaceId ?? randomUUID();
    await fixture.db`
      insert into allrice_organizations(id, slug, name, managed_employee_roster)
      values(${organizationId}, ${`org-${organizationId}`}, ${`Org ${organizationId.slice(0, 8)}`}, ${options?.managed ?? false})
    `;
    await fixture.db`
      insert into allrice_workspaces(id, organization_id, slug, name)
      values(${workspaceId}, ${organizationId}, 'default', '默认工作区')
    `;
    await fixture.db`
      update allrice_organizations set default_workspace_id = ${workspaceId}
      where id = ${organizationId}
    `;
    const adminMembershipId = randomUUID();
    await fixture.db`
      insert into allrice_memberships(id, organization_id, user_id, role, active)
      values(${adminMembershipId}, ${organizationId}, ${adminUserId}, 'admin', true)
    `;
    const context = await authenticateInWorkspace(
      adminUserId,
      organizationId,
      workspaceId,
    );
    return {
      organizationId,
      workspaceId,
      adminMembershipId,
      context,
      async addMember(role: 'admin' | 'member' = 'member') {
        const userId = randomUUID();
        const membershipId = randomUUID();
        await fixture.db`
          insert into allrice_users(id, email, display_name, password_hash)
          values(${userId}, ${`${userId}@example.test`}, ${`Member ${userId.slice(0, 6)}`}, 'not-a-login')
        `;
        await fixture.db`
          insert into allrice_memberships(id, organization_id, user_id, role, active)
          values(${membershipId}, ${organizationId}, ${userId}, ${role}, true)
        `;
        return {
          userId,
          membershipId,
          context: await authenticateInWorkspace(
            userId,
            organizationId,
            workspaceId,
          ),
        };
      },
    };
  }

  async function runBehindDeploymentLock<T>(
    organizationId: string,
    workspaceId: string,
    expectedWaiters: number,
    launch: () => Promise<T>,
    whileBlocked?: () => Promise<void>,
  ): Promise<T> {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notifyPid!: (pid: number) => void;
    const held = new Promise<number>((resolve) => {
      notifyPid = resolve;
    });
    const lockKey = `employee-deployments:${organizationId}:${workspaceId}`;
    const locker = fixture.db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      notifyPid(row!.pid);
      await wait;
    });
    const pid = await Promise.race([
      held,
      locker.then(() => {
        throw new Error('Deployment advisory lock closed early');
      }),
    ]);
    const running = launch();
    try {
      await expect
        .poll(
          async () => {
            const [row] = await fixture.db<{ count: number }[]>`
              with recursive blocked as (
                select pid from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid))
                union
                select a.pid from pg_stat_activity a
                join blocked b on b.pid = any(pg_blocking_pids(a.pid))
              )
              select count(*)::int as count from blocked
            `;
            return row?.count ?? 0;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(expectedWaiters);
      if (whileBlocked) await whileBlocked();
    } finally {
      release();
      await locker;
    }
    return running;
  }

  async function waitUntilBlockedBy(blockerPid: number, expectedWaiters = 1) {
    await expect
      .poll(
        async () => {
          const [row] = await fixture.db<{ count: number }[]>`
            with recursive blocked as (
              select pid from pg_stat_activity
              where ${blockerPid} = any(pg_blocking_pids(pid))
              union
              select a.pid from pg_stat_activity a
              join blocked b on b.pid = any(pg_blocking_pids(a.pid))
            )
            select count(*)::int as count from blocked
          `;
          return row?.count ?? 0;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(expectedWaiters);
  }

  it('serializes concurrent setDefaultEmployee double-clicks without 23505 or 40P01', async () => {
    const tenant = await seedTenantWorkspace();
    const rice = await ensureDefaultEmployee(
      tenant.context,
      tenant.workspaceId,
    );
    expect(rice).not.toBeNull();
    const e1 = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Default Target 1',
      description: 'First concurrent default target',
      partnerProfile: DefaultPartnerProfile,
    });
    const e2 = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Default Target 2',
      description: 'Second concurrent default target',
      partnerProfile: DefaultPartnerProfile,
    });
    const e3 = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Default Target 3',
      description: 'Third concurrent default target',
      partnerProfile: DefaultPartnerProfile,
    });
    const targets = [rice!.id, e1.id, e2.id, e3.id];

    for (let round = 0; round < 6; round++) {
      await runBehindDeploymentLock(
        tenant.organizationId,
        tenant.workspaceId,
        4,
        () =>
          Promise.all(
            targets.map((assignmentId) =>
              setDefaultEmployee(tenant.context, assignmentId, {
                workspaceId: tenant.workspaceId,
              }),
            ),
          ),
      );
      const defaults = await fixture.db<{ id: string }[]>`
        select id from allrice_employee_assignments
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and user_id = ${adminUserId}
          and active and is_default
      `;
      expect(defaults).toHaveLength(1);
      expect(targets).toContain(defaults[0]!.id);
    }
  }, 30_000);

  it('serializes setDefaultEmployee concurrently with changeAdminTenantEmployee default updates', async () => {
    const company = await createManagedOrganization(adminContext, {
      name: '并发默认测试公司',
      businessContext: '测试并发默认员工切换',
    });
    const member = (
      await importOrganizationPeople(adminContext, company.organizationId, {
        people: [
          {
            username: `default-race-${randomUUID().slice(0, 8)}`,
            displayName: '测试员工',
            jobTitle: '运营',
            responsibilities: '测试',
          },
        ],
      })
    ).created[0]!;
    const memberSession = await createSession(member.userId);
    const memberContext = (await authenticateSession(memberSession.token, {
      organizationId: company.organizationId,
      workspaceId: company.defaultWorkspaceId,
    }))!;

    const p1 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Platform One',
    });
    const p2 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Platform Two',
    });
    await p1.preview();
    expect((await p1.publish()).valid).toBe(true);
    await p2.preview();
    expect((await p2.publish()).valid).toBe(true);

    for (const p of [p1, p2]) {
      await changeAdminTenantEmployee(adminContext, company.organizationId, {
        workspaceId: company.defaultWorkspaceId,
        employeeId: p.employeeId,
        revisionId: p.revisionId,
        expectedVersion: null,
        action: 'assign',
      });
    }
    const [a1] = await fixture.db<{ id: string }[]>`
      select a.id from allrice_employee_assignments a
      join allrice_platform_employee_tenant_assignments d
        on d.tenant_employee_id = a.employee_id
       and d.workspace_id = a.workspace_id
      where d.employee_id = ${p1.employeeId}
        and a.workspace_id = ${company.defaultWorkspaceId}
        and a.user_id = ${member.userId} and a.active
    `;
    const [a2] = await fixture.db<{ id: string }[]>`
      select a.id from allrice_employee_assignments a
      join allrice_platform_employee_tenant_assignments d
        on d.tenant_employee_id = a.employee_id
       and d.workspace_id = a.workspace_id
      where d.employee_id = ${p2.employeeId}
        and a.workspace_id = ${company.defaultWorkspaceId}
        and a.user_id = ${member.userId} and a.active
    `;
    expect(a1?.id).toBeTruthy();
    expect(a2?.id).toBeTruthy();

    for (let round = 0; round < 4; round++) {
      const targetPlatform = round % 2 === 0 ? p2 : p1;
      const targetUserAssignment = round % 2 === 0 ? a1!.id : a2!.id;
      const [dep] = await fixture.db<{ version: string }[]>`
        select md5(to_jsonb(d)::text) as version
        from allrice_platform_employee_tenant_assignments d
        where d.employee_id = ${targetPlatform.employeeId}
          and d.organization_id = ${company.organizationId}
          and d.workspace_id = ${company.defaultWorkspaceId}
      `;
      await runBehindDeploymentLock(
        company.organizationId,
        company.defaultWorkspaceId,
        2,
        () =>
          Promise.all([
            setDefaultEmployee(memberContext, targetUserAssignment, {
              workspaceId: company.defaultWorkspaceId,
            }),
            changeAdminTenantEmployee(adminContext, company.organizationId, {
              workspaceId: company.defaultWorkspaceId,
              employeeId: targetPlatform.employeeId,
              revisionId: targetPlatform.revisionId,
              expectedVersion: dep!.version,
              action: 'default',
            }),
          ]),
      );
      const defaults = await fixture.db<{ id: string }[]>`
        select id from allrice_employee_assignments
        where organization_id = ${company.organizationId}
          and workspace_id = ${company.defaultWorkspaceId}
          and user_id = ${member.userId}
          and active and is_default
      `;
      expect(defaults).toHaveLength(1);
    }
  }, 30_000);

  it('serializes disablePlatformEmployee against manageEmployeeAssignments and updateEmployeeStatus without 40P01 and clears is_default', async () => {
    for (const competitor of ['manage', 'archive'] as const) {
      const tenant = await seedTenantWorkspace();
      const memberA = await tenant.addMember('member');
      const memberB = await tenant.addMember('member');
      const source = await createEmployeeAdministrationFixture(fixture.db, {
        name: `Platform Disable Race ${competitor}`,
      });
      await source.preview();
      expect(
        (
          await publishPlatformEmployee(source.employeeId, {
            workspaceIds: [tenant.workspaceId],
          })
        ).valid,
      ).toBe(true);

      const [deployment] = await fixture.db<{ tenant_employee_id: string }[]>`
        select tenant_employee_id from allrice_platform_employee_tenant_assignments
        where employee_id = ${source.employeeId}
          and workspace_id = ${tenant.workspaceId} and active
      `;
      expect(deployment?.tenant_employee_id).toBeTruthy();

      const results = await runBehindDeploymentLock(
        tenant.organizationId,
        tenant.workspaceId,
        2,
        () =>
          Promise.allSettled([
            disablePlatformEmployee(
              source.employeeId,
              { reason: 'Concurrent disable safety test' },
              'platform-admin',
            ),
            competitor === 'manage'
              ? manageEmployeeAssignments(tenant.context, {
                  workspaceId: tenant.workspaceId,
                  employeeId: deployment!.tenant_employee_id,
                  userIds: [adminUserId, memberA.userId, memberB.userId],
                })
              : updateEmployeeStatus(
                  tenant.context,
                  deployment!.tenant_employee_id,
                  {
                    workspaceId: tenant.workspaceId,
                    status: 'archived',
                  },
                ),
          ]),
      );

      expect(results[0].status).toBe('fulfilled');
      if (results[1].status === 'rejected') {
        expect(results[1].reason).toBeInstanceOf(EmployeeHubError);
        expect((results[1].reason as EmployeeHubError).code).toBe('not_found');
      }

      const [tenantEmployee] = await fixture.db<{ status: string }[]>`
        select status from allrice_employees
        where id = ${deployment!.tenant_employee_id}
      `;
      expect(tenantEmployee?.status).toBe('archived');

      const lingering = await fixture.db<
        { active: boolean; is_default: boolean }[]
      >`
        select active, is_default from allrice_employee_assignments
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and employee_id = ${deployment!.tenant_employee_id}
          and (active or is_default)
      `;
      expect(lingering).toEqual([]);
    }
  }, 30_000);

  it('orders multi-workspace advisory and FOR SHARE locks consistently across disable, publish, and rollback', async () => {
    // Generate two org/workspace pairs where org order is opposite to workspace_id order.
    let org1 = randomUUID();
    let org2 = randomUUID();
    let ws1 = randomUUID();
    let ws2 = randomUUID();
    if (org1 > org2) [org1, org2] = [org2, org1];
    if (ws1 > ws2) [ws1, ws2] = [ws2, ws1];
    // Assign larger workspace_id (ws2) to smaller org (org1), and smaller workspace_id (ws1) to larger org (org2).
    const tenantA = await seedTenantWorkspace({
      organizationId: org1,
      workspaceId: ws2,
    });
    const tenantB = await seedTenantWorkspace({
      organizationId: org2,
      workspaceId: ws1,
    });

    const p1 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Cross-Org Disable Employee',
    });
    const p2 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Cross-Org Publish Employee',
    });
    await p1.preview();
    expect(
      (
        await publishPlatformEmployee(p1.employeeId, {
          workspaceIds: [tenantA.workspaceId, tenantB.workspaceId],
        })
      ).valid,
    ).toBe(true);
    await p2.preview();
    expect(
      (
        await publishPlatformEmployee(p2.employeeId, {
          workspaceIds: [tenantA.workspaceId, tenantB.workspaceId],
        })
      ).valid,
    ).toBe(true);

    // Prepare a second published revision for p2 so we can test publish + rollback concurrently with disable.
    const saved = await savePlatformEmployeeDraft(p2.employeeId, {
      definition: { ...p2.definition, description: 'Rev 2 description' },
      expectedRevisionId: p2.revisionId,
    });
    const compiled = await compilePlatformEmployee(
      p2.employeeId,
      'platform-admin',
      saved!.currentDraft!.id,
    );
    expect(compiled.valid).toBe(true);
    await p2.preview();

    const assertLargerWorkspaceUnlocked = async () => {
      const largerKey = `employee-deployments:${tenantA.organizationId}:${tenantA.workspaceId}`;
      const [probe] = await fixture.db<{ acquired: boolean }[]>`
        select pg_try_advisory_xact_lock(hashtextextended(${largerKey}, 0)) as acquired
      `;
      expect(probe?.acquired).toBe(true);
    };

    const [disabled, published] = await runBehindDeploymentLock(
      tenantB.organizationId,
      tenantB.workspaceId,
      2,
      () =>
        Promise.all([
          disablePlatformEmployee(
            p1.employeeId,
            { reason: 'Cross-org concurrent disable' },
            'platform-admin',
          ),
          publishPlatformEmployee(p2.employeeId, {
            scope: 'assigned',
            expectedRevisionId: saved!.currentDraft!.id,
          }),
        ]),
      assertLargerWorkspaceUnlocked,
    );
    expect(disabled.disabledWorkspaceCount).toBe(2);
    expect(published.valid).toBe(true);

    // Now test concurrent rollbackPlatformEmployee on p2 with a fresh p3 disable across both workspaces.
    const p3 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Cross-Org Rollback Competitor',
    });
    await p3.preview();
    expect(
      (
        await publishPlatformEmployee(p3.employeeId, {
          workspaceIds: [tenantA.workspaceId, tenantB.workspaceId],
        })
      ).valid,
    ).toBe(true);

    const [disabled3, rolledBack] = await runBehindDeploymentLock(
      tenantB.organizationId,
      tenantB.workspaceId,
      2,
      () =>
        Promise.all([
          disablePlatformEmployee(
            p3.employeeId,
            { reason: 'Cross-org concurrent disable vs rollback' },
            'platform-admin',
          ),
          rollbackPlatformEmployee(p2.employeeId, {
            revisionId: p2.revisionId,
            reason: 'Cross-org rollback lock ordering check',
          }),
        ]),
      assertLargerWorkspaceUnlocked,
    );
    expect(disabled3.disabledWorkspaceCount).toBe(2);
    expect(rolledBack.revisionId).toBe(p2.revisionId);
  }, 45_000);

  it('reactivates previously default assignments cleanly after disable and guards legacy stale inactive is_default rows', async () => {
    const tenant = await seedTenantWorkspace();
    const rice = await ensureDefaultEmployee(
      tenant.context,
      tenant.workspaceId,
    );
    expect(rice).not.toBeNull();

    const p1 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Platform Default Employee',
    });
    await p1.preview();
    expect(
      (
        await publishPlatformEmployee(p1.employeeId, {
          workspaceIds: [tenant.workspaceId],
        })
      ).valid,
    ).toBe(true);

    const [dep] = await fixture.db<{ tenant_employee_id: string }[]>`
      select tenant_employee_id from allrice_platform_employee_tenant_assignments
      where employee_id = ${p1.employeeId}
        and workspace_id = ${tenant.workspaceId} and active
    `;
    const [p1Assign] = await fixture.db<{ id: string }[]>`
      select id from allrice_employee_assignments
      where organization_id = ${tenant.organizationId}
        and workspace_id = ${tenant.workspaceId}
        and employee_id = ${dep!.tenant_employee_id}
        and user_id = ${adminUserId} and active
    `;
    await setDefaultEmployee(tenant.context, p1Assign!.id, {
      workspaceId: tenant.workspaceId,
    });

    // Step 1: disablePlatformEmployee must clear is_default = false.
    await disablePlatformEmployee(
      p1.employeeId,
      { reason: 'Disable current default' },
      'platform-admin',
    );
    const [afterDisable] = await fixture.db<
      { active: boolean; is_default: boolean }[]
    >`
      select active, is_default from allrice_employee_assignments
      where id = ${p1Assign!.id}
    `;
    expect(afterDisable).toEqual({ active: false, is_default: false });

    // Step 2: Set Rice as active default, then re-enable tenant employee and reactivate via manageEmployeeAssignments.
    await setDefaultEmployee(tenant.context, rice!.id, {
      workspaceId: tenant.workspaceId,
    });
    await fixture.db`
      update allrice_employees set status = 'active'
      where id = ${dep!.tenant_employee_id}
    `;
    await manageEmployeeAssignments(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: dep!.tenant_employee_id,
      userIds: [adminUserId],
    });
    const [afterManage] = await fixture.db<
      { active: boolean; is_default: boolean }[]
    >`
      select active, is_default from allrice_employee_assignments
      where id = ${p1Assign!.id}
    `;
    expect(afterManage).toEqual({ active: true, is_default: false });

    // Step 3: Legacy corrupted (active=false, is_default=true) defense across all 3 reactivation paths.
    // 3a. employeehub.ts manageEmployeeAssignments
    await fixture.db`
      update allrice_employee_assignments
      set active = false, is_default = true
      where id = ${p1Assign!.id}
    `;
    await manageEmployeeAssignments(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: dep!.tenant_employee_id,
      userIds: [adminUserId],
    });
    expect(
      (
        await fixture.db<{ active: boolean; is_default: boolean }[]>`
          select active, is_default from allrice_employee_assignments where id = ${p1Assign!.id}
        `
      )[0],
    ).toEqual({ active: true, is_default: false });

    // 3b. employee-quality.ts updateEmployeeRelease
    await fixture.db`
      update allrice_employee_assignments
      set active = false, is_default = true
      where id = ${p1Assign!.id}
    `;
    await updateEmployeeRelease(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: dep!.tenant_employee_id,
      action: 'rollback',
    });
    expect(
      (
        await fixture.db<{ active: boolean; is_default: boolean }[]>`
          select active, is_default from allrice_employee_assignments where id = ${p1Assign!.id}
        `
      )[0],
    ).toEqual({ active: true, is_default: false });

    // 3c & 3d. workspace/service.ts ensureDefaultEmployee in a non-managed workspace
    // (where ensureDefaultEmployee runs the Rice ON CONFLICT DO UPDATE at line 431).
    const unmanaged = await seedTenantWorkspace({ managed: false });
    const unmanagedRice = await ensureDefaultEmployee(
      unmanaged.context,
      unmanaged.workspaceId,
    );
    expect(unmanagedRice).not.toBeNull();
    const otherEmployee = await createEmployee(unmanaged.context, {
      workspaceId: unmanaged.workspaceId,
      name: 'Unmanaged Default Employee',
      description: 'Active default while Rice has legacy stale is_default=true',
      partnerProfile: DefaultPartnerProfile,
    });
    await setDefaultEmployee(unmanaged.context, otherEmployee.id, {
      workspaceId: unmanaged.workspaceId,
    });
    await fixture.db`
      update allrice_employee_assignments
      set active = false, is_default = true
      where id = ${unmanagedRice!.id}
    `;
    const ensuredWithOtherDefault = await ensureDefaultEmployee(
      unmanaged.context,
      unmanaged.workspaceId,
    );
    expect(ensuredWithOtherDefault?.id).toBe(otherEmployee.id);
    expect(
      (
        await fixture.db<{ active: boolean; is_default: boolean }[]>`
          select active, is_default from allrice_employee_assignments where id = ${unmanagedRice!.id}
        `
      )[0],
    ).toEqual({ active: true, is_default: false });

    // 3d. When NO active default exists and Rice is inactive, ensureDefaultEmployee restores Rice as default.
    await fixture.db`
      update allrice_employee_assignments
      set active = false, is_default = false
      where organization_id = ${unmanaged.organizationId}
        and workspace_id = ${unmanaged.workspaceId}
        and user_id = ${adminUserId}
    `;
    const restoredRice = await ensureDefaultEmployee(
      unmanaged.context,
      unmanaged.workspaceId,
    );
    expect(restoredRice?.id).toBe(unmanagedRice!.id);
    expect(restoredRice?.isDefault).toBe(true);
  }, 30_000);

  it('keeps assignment and chat session versions atomic under concurrent assignEmployeeVersion calls', async () => {
    const tenant = await seedTenantWorkspace();
    const created = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Version Race Employee',
      description: 'Tests atomic version assignment',
      partnerProfile: DefaultPartnerProfile,
    });
    const v2 = await publishEmployeeVersion(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: created.employeeId,
    });
    const v3 = await publishEmployeeVersion(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: created.employeeId,
    });
    const sessionIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const session = await createChatSession(tenant.context, {
        workspaceId: tenant.workspaceId,
        employeeAssignmentId: created.id,
        title: `Version consistency session ${i}`,
      });
      sessionIds.push(session.id);
    }

    for (let round = 0; round < 6; round++) {
      const versions = round % 2 === 0 ? [v2.id, v3.id] : [v3.id, v2.id];
      await runBehindDeploymentLock(
        tenant.organizationId,
        tenant.workspaceId,
        2,
        () =>
          Promise.all(
            versions.map((employeeVersionId) =>
              assignEmployeeVersion(tenant.context, created.id, {
                workspaceId: tenant.workspaceId,
                employeeVersionId,
              }),
            ),
          ),
      );

      const [assignmentRow] = await fixture.db<
        { employee_version_id: string }[]
      >`
        select employee_version_id from allrice_employee_assignments
        where id = ${created.id}
      `;
      const sessionRows = await fixture.db<{ employee_version_id: string }[]>`
        select employee_version_id from allrice_chat_sessions
        where id = any(${fixture.db.array(sessionIds)}::uuid[])
      `;
      expect(sessionRows).toHaveLength(3);
      for (const sessionRow of sessionRows) {
        expect(sessionRow.employee_version_id).toBe(
          assignmentRow!.employee_version_id,
        );
      }
    }
  }, 30_000);

  it('maintains an O(1) SQL budget for manageEmployeeAssignments and updateEmployeeStatus across 0/1/8/50 users and orders organization upsert', async () => {
    const tenant = await seedTenantWorkspace();
    const members: Awaited<ReturnType<typeof tenant.addMember>>[] = [];
    for (let i = 0; i < 50; i++) {
      const member = await tenant.addMember('member');
      await ensureDefaultEmployee(member.context, tenant.workspaceId);
      members.push(member);
    }
    const employee = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Batch Employee',
      description: 'Tests O(1) SQL batch assignment and Rice default restore',
      partnerProfile: DefaultPartnerProfile,
    });

    const [schemaRow] = await fixture.db<{ schema: string }[]>`
      select current_schema() as schema
    `;
    const schema = schemaRow!.schema;
    const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
    url.searchParams.set('options', `-csearch_path=${schema},public`);
    let queryCount = 0;
    let counting = false;
    const countingDb = postgres(url.toString(), {
      max: 4,
      onnotice: () => {},
      connect_timeout: 5,
      debug: () => {
        if (counting) queryCount++;
      },
    });
    const getDbSpy = vi
      .spyOn(client, 'getDatabase')
      .mockReturnValue(countingDb);
    try {
      const measure = async (operation: () => Promise<unknown>) => {
        queryCount = 0;
        counting = true;
        try {
          await operation();
        } finally {
          counting = false;
        }
        return queryCount;
      };

      const grantCounts: Record<number, number> = {};
      const revokeCounts: Record<number, number> = {};
      for (const size of [0, 1, 8, 50]) {
        const subset = members.slice(0, size).map((m) => m.userId);
        grantCounts[size] = await measure(() =>
          manageEmployeeAssignments(tenant.context, {
            workspaceId: tenant.workspaceId,
            employeeId: employee.employeeId,
            userIds: subset,
          }),
        );
        // Promote the batch employee to default for every user in the subset so removal exercises batch Rice restore.
        if (size > 0) {
          await fixture.db`
            update allrice_employee_assignments
            set is_default = false
            where organization_id = ${tenant.organizationId}
              and workspace_id = ${tenant.workspaceId}
              and user_id = any(${fixture.db.array(subset)}::uuid[])
              and is_default
          `;
          await fixture.db`
            update allrice_employee_assignments
            set is_default = true
            where organization_id = ${tenant.organizationId}
              and workspace_id = ${tenant.workspaceId}
              and employee_id = ${employee.employeeId}
              and user_id = any(${fixture.db.array(subset)}::uuid[])
              and active
          `;
        }
        revokeCounts[size] = await measure(() =>
          manageEmployeeAssignments(tenant.context, {
            workspaceId: tenant.workspaceId,
            employeeId: employee.employeeId,
            userIds: [],
          }),
        );
        if (size > 0) {
          const restoredDefaults = await fixture.db<{ count: number }[]>`
            select count(*)::int as count
            from allrice_employee_assignments a
            join allrice_employees e on e.id = a.employee_id
            where a.organization_id = ${tenant.organizationId}
              and a.workspace_id = ${tenant.workspaceId}
              and a.user_id = any(${fixture.db.array(subset)}::uuid[])
              and a.active and a.is_default and e.employee_key = 'default-assistant'
          `;
          expect(restoredDefaults[0]!.count).toBe(size);
        }
      }

      // O(1) SQL budget: 50 users uses the exact same wire SQL query count as 1 user
      // (including listEmployeeHub at the end of manageEmployeeAssignments, no O(N) loop).
      expect(grantCounts[0]).toBeLessThanOrEqual(grantCounts[1]!);
      expect(grantCounts[50]).toBe(grantCounts[1]);
      expect(grantCounts[8]).toBe(grantCounts[1]);
      expect(grantCounts[50]).toBeLessThanOrEqual(45);
      expect(revokeCounts[0]).toBeLessThanOrEqual(revokeCounts[1]!);
      expect(revokeCounts[50]).toBe(revokeCounts[1]);
      expect(revokeCounts[8]).toBe(revokeCounts[1]);
      expect(revokeCounts[50]).toBeLessThanOrEqual(45);

      // Verify updateEmployeeStatus(archived) also runs in O(1) SQL across 1 vs 50 users
      // and restores Rice defaults in a single batch query.
      const employeeSmall = await createEmployee(tenant.context, {
        workspaceId: tenant.workspaceId,
        name: 'Small Archive Batch Employee',
        description: 'Baseline 1-user archive SQL count',
        partnerProfile: DefaultPartnerProfile,
      });
      await manageEmployeeAssignments(tenant.context, {
        workspaceId: tenant.workspaceId,
        employeeId: employeeSmall.employeeId,
        userIds: [members[0]!.userId],
      });
      await fixture.db`
        update allrice_employee_assignments
        set is_default = false
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and user_id = ${members[0]!.userId}
          and is_default
      `;
      await fixture.db`
        update allrice_employee_assignments
        set is_default = true
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and employee_id = ${employeeSmall.employeeId}
          and user_id = ${members[0]!.userId}
          and active
      `;
      const archiveCount1 = await measure(() =>
        updateEmployeeStatus(tenant.context, employeeSmall.employeeId, {
          workspaceId: tenant.workspaceId,
          status: 'archived',
        }),
      );

      const allMemberIds = members.map((m) => m.userId);
      await manageEmployeeAssignments(tenant.context, {
        workspaceId: tenant.workspaceId,
        employeeId: employee.employeeId,
        userIds: allMemberIds,
      });
      await fixture.db`
        update allrice_employee_assignments
        set is_default = false
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and user_id = any(${fixture.db.array(allMemberIds)}::uuid[])
          and is_default
      `;
      await fixture.db`
        update allrice_employee_assignments
        set is_default = true
        where organization_id = ${tenant.organizationId}
          and workspace_id = ${tenant.workspaceId}
          and employee_id = ${employee.employeeId}
          and user_id = any(${fixture.db.array(allMemberIds)}::uuid[])
          and active
      `;
      const archiveCount50 = await measure(() =>
        updateEmployeeStatus(tenant.context, employee.employeeId, {
          workspaceId: tenant.workspaceId,
          status: 'archived',
        }),
      );
      expect(archiveCount50).toBe(archiveCount1);
      expect(archiveCount50).toBeLessThanOrEqual(20);
      const [restoredAfterArchive] = await fixture.db<{ count: number }[]>`
        select count(*)::int as count
        from allrice_employee_assignments a
        join allrice_employees e on e.id = a.employee_id
        where a.organization_id = ${tenant.organizationId}
          and a.workspace_id = ${tenant.workspaceId}
          and a.user_id = any(${fixture.db.array(allMemberIds)}::uuid[])
          and a.active and a.is_default and e.employee_key = 'default-assistant'
      `;
      expect(restoredAfterArchive!.count).toBe(50);
    } finally {
      getDbSpy.mockReturnValue(fixture.db);
      await countingDb.end({ timeout: 5 });
    }

    // Verify PG-C03 ordered batch upsert in changeOrganizationAiAssignments.
    const company = await createManagedOrganization(adminContext, {
      name: '批量有序分配公司',
      businessContext: '测试 PG-C03 ORDER BY u.id',
    });
    const imported = await importOrganizationPeople(
      adminContext,
      company.organizationId,
      {
        people: Array.from({ length: 12 }, (_, idx) => ({
          username: `ordered-${idx}-${randomUUID().slice(0, 6)}`,
          displayName: `成员 ${idx}`,
          jobTitle: '运营',
          responsibilities: '测试',
        })),
      },
    );
    const source = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Ordered Org Employee',
    });
    await source.preview();
    expect((await source.publish()).valid).toBe(true);
    const included = await changeOrganizationAiAssignments(
      adminContext,
      company.organizationId,
      {
        workspaceId: company.defaultWorkspaceId,
        employeeId: source.employeeId,
        revisionId: source.revisionId,
        expectedVersion: null,
        action: 'include',
        target: {
          type: 'selected',
          userIds: imported.created.map((p) => p.userId).reverse(),
        },
      },
    );
    expect(included.changedCount).toBe(12);
  }, 45_000);

  it('prevents 40P01 between changeAdminTenantEmployee(default/withdraw) and withContentLocks order-by-id readers', async () => {
    const company = await createManagedOrganization(adminContext, {
      name: '默认与撤回锁序公司',
      businessContext:
        '验证 P1-1 tenant-employees 与 withContentLocks 同序无死锁',
    });
    const member = (
      await importOrganizationPeople(adminContext, company.organizationId, {
        people: [
          {
            username: `tenant-lock-${randomUUID().slice(0, 8)}`,
            displayName: '锁序成员',
            jobTitle: '运营',
            responsibilities: '测试',
          },
        ],
      })
    ).created[0]!;

    const p1 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Tenant Lock Employee A',
    });
    const p2 = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Tenant Lock Employee B',
    });
    await p1.preview();
    expect((await p1.publish()).valid).toBe(true);
    await p2.preview();
    expect((await p2.publish()).valid).toBe(true);

    for (const p of [p1, p2]) {
      await changeAdminTenantEmployee(adminContext, company.organizationId, {
        workspaceId: company.defaultWorkspaceId,
        employeeId: p.employeeId,
        revisionId: p.revisionId,
        expectedVersion: null,
        action: 'assign',
      });
    }

    const assignmentRows = await fixture.db<
      {
        id: string;
        platform_employee_id: string;
        deployment_id: string;
        version: string;
        revision_id: string;
      }[]
    >`
      select a.id, d.employee_id as platform_employee_id, d.id as deployment_id,
        md5(to_jsonb(d)::text) as version, d.revision_id
      from allrice_employee_assignments a
      join allrice_platform_employee_tenant_assignments d
        on d.tenant_employee_id = a.employee_id
       and d.workspace_id = a.workspace_id
      where a.organization_id = ${company.organizationId}
        and a.workspace_id = ${company.defaultWorkspaceId}
        and a.user_id = ${member.userId} and a.active
      order by a.id
    `;
    expect(assignmentRows).toHaveLength(2);
    // smaller has A_new.id < A_old.id (exact P1-1 counterexample when switching default larger -> smaller).
    const smaller = assignmentRows[0]!;
    const larger = assignmentRows[1]!;

    await changeAdminTenantEmployee(adminContext, company.organizationId, {
      workspaceId: company.defaultWorkspaceId,
      employeeId: larger.platform_employee_id,
      revisionId: larger.revision_id,
      expectedVersion: larger.version,
      action: 'default',
    });

    const pairIds = [smaller.id, larger.id];

    // 1. Deterministic lock-order proof for changeAdminTenantEmployee(default) vs withContentLocks.
    // Reader holds pairIds[0] (smaller.id) FOR SHARE, waits until writer blocks on pairIds[0],
    // then acquires pairIds[1] (larger.id) FOR SHARE. Any writer locking larger.id before smaller.id
    // deadlocks 100% deterministically here.
    for (let round = 0; round < 2; round++) {
      const target = round === 0 ? smaller : larger;
      const [dep] = await fixture.db<{ version: string }[]>`
        select md5(to_jsonb(d)::text) as version
        from allrice_platform_employee_tenant_assignments d
        where d.id = ${target.deployment_id}
      `;
      let releaseReader!: () => void;
      const readerWait = new Promise<void>((resolve) => {
        releaseReader = resolve;
      });
      let notifyPid!: (pid: number) => void;
      const readerPidPromise = new Promise<number>((resolve) => {
        notifyPid = resolve;
      });
      const contentReader = fixture.db.begin(async (tx) => {
        await tx`select id from allrice_employee_assignments where id = ${pairIds[0]!} for share`;
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyPid(row!.pid);
        await readerWait;
        await tx`select id from allrice_employee_assignments where id = any(${tx.array(pairIds)}::uuid[]) order by id for share`;
      });
      const readerPid = await readerPidPromise;
      const writer = changeAdminTenantEmployee(
        adminContext,
        company.organizationId,
        {
          workspaceId: company.defaultWorkspaceId,
          employeeId: target.platform_employee_id,
          revisionId: target.revision_id,
          expectedVersion: dep!.version,
          action: 'default',
        },
      );
      try {
        await waitUntilBlockedBy(readerPid, 1);
      } finally {
        releaseReader();
      }
      await expect(Promise.all([contentReader, writer])).resolves.toBeDefined();
    }

    // 2. Deterministic lock-order proof for changeAdminTenantEmployee(withdraw current default larger
    // -> auto-promote smaller) vs withContentLocks + D order-by-id FOR SHARE.
    const [largerDep] = await fixture.db<
      {
        version: string;
        is_default: boolean;
      }[]
    >`
      select md5(to_jsonb(d)::text) as version, d.is_default
      from allrice_platform_employee_tenant_assignments d
      where d.id = ${larger.deployment_id}
    `;
    expect(largerDep?.is_default).toBe(true);

    let releaseWithdrawReader!: () => void;
    const withdrawReaderWait = new Promise<void>((resolve) => {
      releaseWithdrawReader = resolve;
    });
    let notifyWithdrawPid!: (pid: number) => void;
    const withdrawReaderPidPromise = new Promise<number>((resolve) => {
      notifyWithdrawPid = resolve;
    });
    const withdrawContentReader = fixture.db.begin(async (tx) => {
      // Exact withContentLocks order: hold the smaller assignment id first, wait
      // until withdraw+auto-promote blocks on it, then acquire the larger id.
      await tx`select id from allrice_employee_assignments where id = ${pairIds[0]!} for share`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      notifyWithdrawPid(row!.pid);
      await withdrawReaderWait;
      await tx`select id from allrice_employee_assignments where id = any(${tx.array(pairIds)}::uuid[]) order by id for share`;
    });
    const withdrawReaderPid = await withdrawReaderPidPromise;
    const withdrawWriter = changeAdminTenantEmployee(
      adminContext,
      company.organizationId,
      {
        workspaceId: company.defaultWorkspaceId,
        employeeId: larger.platform_employee_id,
        revisionId: larger.revision_id,
        expectedVersion: largerDep!.version,
        action: 'withdraw',
      },
    );
    try {
      await waitUntilBlockedBy(withdrawReaderPid, 1);
    } finally {
      releaseWithdrawReader();
    }
    await expect(
      Promise.all([withdrawContentReader, withdrawWriter]),
    ).resolves.toBeDefined();

    const finalAssignments = await fixture.db<
      { id: string; active: boolean; is_default: boolean }[]
    >`
      select id, active, is_default from allrice_employee_assignments
      where id = any(${fixture.db.array(pairIds)}::uuid[])
      order by id
    `;
    expect(finalAssignments).toEqual([
      { id: smaller.id, active: true, is_default: true },
      { id: larger.id, active: false, is_default: false },
    ]);
  }, 30_000);

  it('prevents 40P01 between disablePlatformEmployee and E->D publication readers', async () => {
    for (let round = 0; round < 3; round++) {
      const tenant = await seedTenantWorkspace();
      const source = await createEmployeeAdministrationFixture(fixture.db, {
        name: `Disable Publication Race ${round}`,
      });
      await source.preview();
      expect(
        (
          await publishPlatformEmployee(source.employeeId, {
            workspaceIds: [tenant.workspaceId],
          })
        ).valid,
      ).toBe(true);

      const [dep] = await fixture.db<
        { id: string; tenant_employee_id: string }[]
      >`
        select id, tenant_employee_id from allrice_platform_employee_tenant_assignments
        where employee_id = ${source.employeeId}
          and workspace_id = ${tenant.workspaceId} and active
      `;
      expect(dep).toBeTruthy();

      let releasePub!: () => void;
      const pubWait = new Promise<void>((resolve) => {
        releasePub = resolve;
      });
      let notifyPubPid!: (pid: number) => void;
      const pubPidPromise = new Promise<number>((resolve) => {
        notifyPubPid = resolve;
      });

      // Emulates readWakeRosterEntries('publication'): locks E (FOR SHARE), waits until
      // disablePlatformEmployee blocks on E, then locks D (FOR SHARE) without NOWAIT.
      // Any disablePlatformEmployee locking D before E deadlocks 100% deterministically here.
      const publicationReader = fixture.db.begin(async (tx) => {
        await tx`select id from allrice_employees where id = ${dep!.tenant_employee_id} for share`;
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyPubPid(row!.pid);
        await pubWait;
        await tx`select active from allrice_platform_employee_tenant_assignments where id = ${dep!.id} for share`;
      });
      const pubPid = await pubPidPromise;
      const disabler = disablePlatformEmployee(
        source.employeeId,
        { reason: 'P1-2 E->D lock ordering regression check' },
        'platform-admin',
      );
      try {
        await waitUntilBlockedBy(pubPid, 1);
      } finally {
        releasePub();
      }

      const [, disableResult] = await Promise.all([
        publicationReader,
        disabler,
      ]);
      expect(disableResult.disabledWorkspaceCount).toBe(1);
    }
  }, 30_000);

  it('prevents 40P01 between manageEmployeeAssignments/changeOrganizationAiAssignments and withContentLocks order-by-id readers', async () => {
    const tenant = await seedTenantWorkspace();
    const rice = await ensureDefaultEmployee(
      tenant.context,
      tenant.workspaceId,
    );
    expect(rice).not.toBeNull();
    const members = await Promise.all(
      Array.from({ length: 8 }, () => tenant.addMember('member')),
    );
    for (const m of members) {
      await ensureDefaultEmployee(m.context, tenant.workspaceId);
    }
    const employee = await createEmployee(tenant.context, {
      workspaceId: tenant.workspaceId,
      name: 'Pre-Lock Order Employee',
      description: 'Validates P2-1 pre-lock order against withContentLocks',
      partnerProfile: DefaultPartnerProfile,
    });
    const allUserIds = members.map((m) => m.userId);
    await manageEmployeeAssignments(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: employee.employeeId,
      userIds: allUserIds,
    });

    const removedUserIds = allUserIds.slice(4);
    const targetAssignmentIds = (
      await fixture.db<{ id: string }[]>`
        select a.id from allrice_employee_assignments a
        where a.organization_id = ${tenant.organizationId}
          and a.workspace_id = ${tenant.workspaceId}
          and (
            (a.employee_id = ${employee.employeeId} and a.user_id = any(${fixture.db.array(allUserIds)}::uuid[]))
            or (a.employee_id = ${rice!.employeeId} and a.user_id = any(${fixture.db.array(removedUserIds)}::uuid[]))
          )
        order by a.id
      `
    ).map((row) => row.id);
    expect(targetAssignmentIds).toHaveLength(12);

    // Hold the smallest assignment ID FOR SHARE, wait until manageEmployeeAssignments
    // (removing half, updating half, and restoring Rice defaults) blocks on it, then
    // acquire all remaining assignment IDs in order by id FOR SHARE.
    let releaseReader!: () => void;
    const readerWait = new Promise<void>((resolve) => {
      releaseReader = resolve;
    });
    let notifyReaderPid!: (pid: number) => void;
    const readerPidPromise = new Promise<number>((resolve) => {
      notifyReaderPid = resolve;
    });
    const contentReader = fixture.db.begin(async (tx) => {
      await tx`select id from allrice_employee_assignments where id = ${targetAssignmentIds[0]!} for share`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      notifyReaderPid(row!.pid);
      await readerWait;
      await tx`select id from allrice_employee_assignments where id = any(${tx.array(targetAssignmentIds)}::uuid[]) order by id for share`;
    });
    const readerPid = await readerPidPromise;
    const manager = manageEmployeeAssignments(tenant.context, {
      workspaceId: tenant.workspaceId,
      employeeId: employee.employeeId,
      userIds: allUserIds.slice(0, 4),
    });
    try {
      await waitUntilBlockedBy(readerPid, 1);
    } finally {
      releaseReader();
    }
    await expect(Promise.all([contentReader, manager])).resolves.toBeDefined();

    // Deterministic P2-1 / PG-C03 proof for changeOrganizationAiAssignments vs withContentLocks.
    const company = await createManagedOrganization(adminContext, {
      name: '并发组织分配公司',
      businessContext: '测试 PG-C03/P2-1 并发与 withContentLocks 无死锁',
    });
    const imported = await importOrganizationPeople(
      adminContext,
      company.organizationId,
      {
        people: Array.from({ length: 8 }, (_, idx) => ({
          username: `conc-org-${idx}-${randomUUID().slice(0, 6)}`,
          displayName: `并发成员 ${idx}`,
          jobTitle: '运营',
          responsibilities: '测试',
        })),
      },
    );
    const orgSource = await createEmployeeAdministrationFixture(fixture.db, {
      name: 'Concurrent Org Employee',
    });
    await orgSource.preview();
    expect((await orgSource.publish()).valid).toBe(true);
    const orgUserIds = imported.created.map((p) => p.userId);
    await changeOrganizationAiAssignments(
      adminContext,
      company.organizationId,
      {
        workspaceId: company.defaultWorkspaceId,
        employeeId: orgSource.employeeId,
        revisionId: orgSource.revisionId,
        expectedVersion: null,
        action: 'include',
        target: { type: 'selected', userIds: orgUserIds },
      },
    );
    const [orgDep] = await fixture.db<{ version: string }[]>`
      select md5(to_jsonb(d)::text) as version
      from allrice_platform_employee_tenant_assignments d
      where d.employee_id = ${orgSource.employeeId}
        and d.organization_id = ${company.organizationId}
        and d.workspace_id = ${company.defaultWorkspaceId}
    `;
    const orgAssignIds = (
      await fixture.db<{ id: string }[]>`
        select id from allrice_employee_assignments
        where organization_id = ${company.organizationId}
          and workspace_id = ${company.defaultWorkspaceId}
          and user_id = any(${fixture.db.array(orgUserIds)}::uuid[])
        order by id
      `
    ).map((row) => row.id);
    expect(orgAssignIds).toHaveLength(8);

    let releaseOrgReader!: () => void;
    const orgReaderWait = new Promise<void>((resolve) => {
      releaseOrgReader = resolve;
    });
    let notifyOrgReaderPid!: (pid: number) => void;
    const orgReaderPidPromise = new Promise<number>((resolve) => {
      notifyOrgReaderPid = resolve;
    });
    const orgContentReader = fixture.db.begin(async (tx) => {
      await tx`select id from allrice_employee_assignments where id = ${orgAssignIds[0]!} for share`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      notifyOrgReaderPid(row!.pid);
      await orgReaderWait;
      await tx`select id from allrice_employee_assignments where id = any(${tx.array(orgAssignIds)}::uuid[]) order by id for share`;
    });
    const orgReaderPid = await orgReaderPidPromise;
    const orgWriter = changeOrganizationAiAssignments(
      adminContext,
      company.organizationId,
      {
        workspaceId: company.defaultWorkspaceId,
        employeeId: orgSource.employeeId,
        revisionId: orgSource.revisionId,
        expectedVersion: orgDep!.version,
        action: 'exclude',
        target: { type: 'selected', userIds: [...orgUserIds].reverse() },
      },
    );
    try {
      await waitUntilBlockedBy(orgReaderPid, 1);
    } finally {
      releaseOrgReader();
    }
    await expect(
      Promise.all([orgContentReader, orgWriter]),
    ).resolves.toBeDefined();
  }, 45_000);
});
