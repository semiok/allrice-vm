import {
  EmployeeMarketReceiptPendingError,
  hireFromEmployeeMarket,
  readEmployeeMarket,
  readEmployeeMarketReceipt,
} from './employee-market.ts';
import * as nativeWebCapacity from './native-web-capacity.ts';
import {
  readNativeWebEmployeeIdsBatch,
  rosterOwnerKey,
} from './native-web-roster.ts';
import {
  active,
  current,
  readSelections,
} from './vocational-skill-selection.ts';
import { manageOfficialVocationalSkill } from './vocational-skill-state.ts';
import { readSealedOfficialSkillSources } from '../platform-content/vocational-skill-sources.ts';
import {
  MATERIALS_SCIENCE_PACK_ID,
  vocationalManagedTools,
} from '@allrice/contracts';
import * as sidebarOrder from './employee-sidebar-order.ts';
import { assembleEmployeeKernel } from '../../../../apps/worker/src/employee-kernel.js';
import { resolveEmployeeExecution } from './employeehub.ts';

import { sceneSkillFixture } from './employee-scene-skills.fixture.ts';
import type { RequestContext } from '@allrice/contracts';
import {
  listPersonalSceneSkills,
  savePersonalSceneSkill,
  getPersonalSceneSkillResource,
} from './personal-scene-skills.ts';
import {
  inspectPersonalSceneSkill,
  listPersonalSceneReads,
} from './personal-scene-reads.ts';
import { heartbeatJob } from '../execution/queue.ts';

import { memoryPairDigest } from '../workspace/employee-memory.ts';

import {
  acquireConversationRuntime,
  bindConversationThread,
  recordConversationTurn,
} from '../conversation/conversation-runtime.ts';
import {
  claimConversationSteer,
  consumeConversationSteer,
  rejectConversationSteer,
} from '../conversation/conversation-input.ts';

import {
  loadPersonalRuntimeSceneSkill,
  prepareEmployeeContentContext,
} from './employee-runtime-content.ts';
import { getEmployeeDetails } from './employee-content.ts';
import {
  preparePersonNativeWebRoster,
  readPersonAutomationRoster,
  readPersonNativeWebRoster,
} from './native-web-roster.ts';
import { randomUUID } from 'node:crypto';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  dEntryEmployeeAgentPresetId,
  DefaultPartnerProfile,
  EmployeeInstanceProfileSchema,
  type DEntryEmployeeSessionBinding,
  type EmployeeAccentColor,
  type EmployeeInstance,
} from '@allrice/contracts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as client from '../core/client.ts';
import * as queue from '../execution/queue.ts';
import * as accessCancellation from './employee-access-cancellation.ts';
import * as instances from './employee-instances.ts';
import * as tenantAccess from '../tenant-employee-access.ts';
import * as cloudGrants from './development-cloud-grants.ts';
import * as serviceBuildIdentity from '../service-build-identity.ts';
import {
  closeDEntryAuthorityFeeds,
  createDEntryAuthorityFeed,
  subscribeDEntryEmployeeArchive,
  subscribeDEntryScopedChanges,
  subscribeDEntrySkillChanges,
  type DEntryAuthorityChange,
} from '../d-entry-authority.ts';
import { dEntryOfficialSkillChange } from '../d-entry-authority-channel.ts';
import { updateEmployeeRelease } from './employee-quality.ts';
import * as folderTriggers from '../folder-triggers.ts';
import { lockSchedulePrincipal } from '../native-schedule-authority.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import { seedLegacy3xRolloutPolicy } from '../d-entry-release-policy.fixture.ts';
import { readPersonVmEmployeeInstructions } from '../capabilities/person-vm-scheduled-wake.ts';
import {
  dEntryReleasePolicyKey,
  readPersonVmDiskPreparationTarget,
} from '../d-entry-release-policy.ts';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import {
  createDEntryCutoverGateStore,
  readDEntryCutoverState,
} from '../d-entry-account-cutover.ts';
import { lockDEntryVocationalInputSkills } from '../d-entry-vocational-input.ts';
import {
  assertDEntryA2WriteOpen,
  finishDEntryA2Write,
  recordDEntryA2Write,
} from '../d-entry-a2-write-revocation.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../d-entry-employee-session.ts';
import {
  listAdminTenantMembers,
  updateAdminTenantMember,
} from '../tenant-administration.ts';
import { createEmployeeAdministrationFixture } from '../employee-administration.fixture.ts';
import { assertWorkbenchSession } from '../artifact-review.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createLocalCommandFixture } from '../local-command.fixture.ts';
import { resolveTaskRuntimePolicy } from '../task-runtime-policy.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  revokeSession,
} from '../identity.ts';
import {
  changeAdminTenantEmployee,
  listAdminTenantEmployees,
} from '../tenant-employees.ts';
import {
  createAssignedChatSession,
  createChatSession,
  createPersonalEmployeeMemory,
  getEmployeeWorkspace,
  listChatSessions,
  sendChatMessage,
} from '../workspace/service.ts';
import {
  publishPlatformEmployee,
  savePlatformEmployeeDraft,
  disablePlatformEmployee,
  assignPublishedPlatformEmployeeToWorkspace,
  materializePlatformEmployeeRevision,
} from './platform-employees.ts';
import {
  assertEmployeeInstanceAdmission,
  createEmployeeInstance,
  ensureGeneralEmployeeInstance,
  getEmployeeInstance,
  listEmployeeInstances,
  lockEmployeeInstanceAdmissionIdentity,
  prepareEmployeeInstanceSnapshot,
  updateEmployeeInstance,
  updateEmployeeProfileFromChat,
  changeEmployeeInstanceLifecycle,
  getEmployeeInstanceForHistory,
  getEmployeeInstanceHistory,
  listHistoricalEmployeeInstances,
} from './employee-instances.ts';
import {
  createEmployee,
  manageEmployeeAssignments,
  updateEmployeeStatus,
} from './employeehub.ts';

const e3HttpAuth = vi.hoisted(() => ({
  context: null as RequestContext | null,
}));
vi.mock('../../../../apps/web/lib/identity/session', () => ({
  getRequestContext: async () => e3HttpAuth.context,
}));

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite('MET179 employee instances (isolated PostgreSQL; no model)', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
    // Synthetic SQL approval only; production must provide a measured artifact.
    vi.stubEnv('ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    fixture = await createRuntimeFixtureDatabase();
    await seedLegacy3xRolloutPolicy(fixture.db);
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
  }, 120000);
  beforeEach(async () => {
    await seedLegacy3xRolloutPolicy(fixture.db);
  });
  afterAll(async () => {
    await closeDEntryAuthorityFeeds();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) await fixture.close();
  });
  async function principal(
    organizationSlug = `instance-${randomUUID()}`,
    role: 'member' | 'admin' = 'member',
  ) {
    const p = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug,
        organizationName: 'Synthetic instance company',
        workspaceSlug: 'default',
        workspaceName: 'Synthetic workspace',
        email: `${randomUUID()}@example.test`,
        displayName: 'Synthetic member',
        role,
      },
      fixture.db,
    );
    const login = await createSession(p.user.id);
    const context = await authenticateSession(login.token, {
      organizationId: p.organizationId,
      workspaceId: p.workspaceId,
    });
    if (!context) throw Error('fixture_login');
    return { ...p, login, context };
  }
  async function setup(
    profileWrite = false,
    basicRice = false,
    accentColor?: EmployeeAccentColor,
  ) {
    const slug = `instance-${randomUUID()}`;
    const admin = await principal(undefined, 'admin'),
      a = await principal(slug),
      b = await principal(slug);
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', admin.user.email);
    const original = await createEmployeeAdministrationFixture(fixture.db, {
      accentColor,
    });
    const [rice] = basicRice
      ? await fixture.db`select id from allrice_platform_employees where employee_key='rice'`
      : [];
    const source = basicRice
      ? {
          ...original,
          employeeId: rice!.id as string,
          definition: {
            ...original.definition,
            key: 'rice',
            name: 'Platform assistant',
          },
        }
      : original;
    if (profileWrite || basicRice)
      await savePlatformEmployeeDraft(source.employeeId, {
        definition: {
          ...source.definition,
          capabilities: {
            ...source.definition.capabilities,
            toolNames: ['workspace.skill.read', 'workspace.export.create'],
          },
        },
        ...(!basicRice ? { expectedRevisionId: source.revisionId } : {}),
      });
    await source.preview(source.employeeId);
    expect((await source.publish(source.employeeId)).valid).toBe(true);
    const entry = async () =>
      (
        await listAdminTenantEmployees(
          admin.context,
          a.organizationId,
          a.workspaceId,
        )
      ).employees.find((e) => e.employeeId === source.employeeId)!;
    const change = async (action: 'assign' | 'withdraw') => {
      const e = await entry();
      return changeAdminTenantEmployee(admin.context, a.organizationId, {
        workspaceId: a.workspaceId,
        employeeId: source.employeeId,
        action,
        revisionId:
          action === 'assign' ? e.revisionId : e.deployment!.revisionId,
        expectedVersion: e.deployment?.version ?? null,
      });
    };
    await change('assign');
    const assignment = (
      await getEmployeeWorkspace(a.context, a.workspaceId)
    ).employees.find(
      (e) =>
        e.employeeKey ===
        (basicRice ? 'default-assistant' : source.definition.key),
    )!;
    const bAssignment = (
      await getEmployeeWorkspace(b.context, b.workspaceId)
    ).employees.find(
      (e) =>
        e.employeeKey ===
        (basicRice ? 'default-assistant' : source.definition.key),
    )!;
    const input = (name: string) => ({
      workspaceId: a.workspaceId,
      assignmentId: assignment.id,
      requestId: randomUUID(),
      profile: { name },
    });
    const custom = (name: string) =>
      createEmployeeInstance(a.context, input(name));
    const session = (id: string) =>
      createChatSession(a.context, {
        workspaceId: a.workspaceId,
        employeeInstanceId: id,
        title: 'Instance task',
      });
    return {
      admin,
      a,
      b,
      source,
      assignment,
      bAssignment,
      change,
      input,
      custom,
      session,
    };
  }
  async function rosterCounts() {
    const [counts] = await fixture.db`select
      (select count(*)::int from allrice_employee_instances) instances,
      (select count(*)::int from allrice_employee_instance_revisions) revisions,
      (select count(*)::int from allrice_audit_events) audit,
      (select count(*)::int from allrice_employee_assignments) assignments,
      (select count(*)::int from allrice_runs) runs,
      (select count(*)::int from allrice_jobs) jobs`;
    return counts;
  }
  it('reads only the currently authorized employee instruction revision', async () => {
    const f = await setup();
    const employee = await f.custom('Original employee');
    const binding = {
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      organizationId: f.a.organizationId,
      personId: f.a.user.id,
    };
    await fixture.db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${fixture.db.json({
        revision: 'employee-instructions-test',
        defaultGeneration: '3.x',
        selections: [
          {
            organizationId: binding.organizationId,
            personId: binding.personId,
          },
        ],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    try {
      const entry = {
        workspaceId: employee.workspaceId,
        employeeInstanceId: employee.id,
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      };
      const read = (target = entry, owner = binding) =>
        readPersonVmEmployeeInstructions(owner, target, fixture.db);
      await expect(read()).resolves.toMatchObject({
        name: 'Original employee',
        role: f.source.definition.identity.role,
        mission: f.source.definition.identity.mission,
      });
      await expect(
        read(entry, { ...binding, personId: f.b.user.id }),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      let acquired!: () => void;
      let release!: () => void;
      const locked = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const locker = fixture.db.begin(async (tx) => {
        await tx`lock table allrice_employee_instances in access exclusive mode`;
        acquired();
        await held;
      });
      try {
        await Promise.race([locked, locker]);
        await expect(read()).rejects.toMatchObject({ code: '57014' });
      } finally {
        release();
        await locker;
      }
      const revised = await updateEmployeeInstance(f.a.context, employee.id, {
        workspaceId: employee.workspaceId,
        requestId: randomUUID(),
        expectedRevision: employee.revision,
        profile: {
          name: 'Renamed employee',
          mission: 'Review all sources',
          workStyle: 'Verify first',
          expressionStyle: 'structured',
        },
      });
      await expect(read()).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      await expect(
        read({ ...entry, employeeRevision: revised.revision }),
      ).resolves.toMatchObject(revised.profile);
    } finally {
      await fixture.db`delete from allrice_settings where key=${dEntryReleasePolicyKey}
        and scope_type='system' and scope_id is null`;
    }
  });
  it('publishes the committed roster change when the application creates a custom employee', async () => {
    const f = await setup();
    const existing = await preparePersonNativeWebRoster(f.a.context);
    const [namespace] = await fixture.db<{ schema: string }[]>`
      select current_schema() as schema`;
    const notifications: unknown[] = [];
    const subscription = await fixture.db.listen(
      'allrice_d_entry_authority',
      (payload) => notifications.push(JSON.parse(payload)),
    );
    try {
      const created = await f.custom('New employee with roster observer');
      await vi.waitFor(() =>
        expect(notifications).toContainEqual({
          schema: namespace!.schema,
          table: 'allrice_employee_instances',
          id: null,
          organizationId: f.a.organizationId,
          workspaceId: f.a.workspaceId,
          personId: f.a.user.id,
        }),
      );
      const current = await readPersonNativeWebRoster(f.a.context);
      expect(current.digest).not.toBe(existing.digest);
      expect(current.entries).toContainEqual(
        expect.objectContaining({ employeeInstanceId: created.id }),
      );
    } finally {
      await subscription.unlisten();
    }
  });
  it('publishes exact affected people for inherited and explicitly managed employee assignments', async () => {
    const f = await setup();
    vi.stubEnv(
      'ALLRICE_PLATFORM_ADMIN_EMAILS',
      `${f.admin.user.email},${f.a.user.email}`,
    );
    const created = await createEmployee(f.a.context, {
      workspaceId: f.a.workspaceId,
      name: 'Explicit employee assignment',
      description: 'Synthetic roster notification regression',
      partnerProfile: DefaultPartnerProfile,
    });
    const [current] = await fixture.db<{ schema: string; slug: string }[]>`
      select current_schema() as schema, slug from allrice_organizations where id=${f.a.organizationId}`;
    if (!current) throw Error('missing synthetic organization');
    const personIds: (string | null)[] = [];
    const subscription = await fixture.db.listen(
      'allrice_d_entry_authority',
      (payload) => {
        const notice = JSON.parse(payload);
        if (
          notice.schema === current.schema &&
          notice.organizationId === f.a.organizationId &&
          notice.workspaceId === f.a.workspaceId &&
          notice.table === 'allrice_employee_assignments' &&
          notice.id === null
        )
          personIds.push(notice.personId);
      },
    );
    try {
      // Real membership provisioning synchronizes the existing deployment and
      // has just one newly affected person among the existing workspace members.
      const newcomer = await principal(current.slug);
      expect(
        await fixture.db`
        select id from allrice_employee_assignments
        where user_id=${newcomer.user.id} and employee_id=${f.assignment.employeeId} and active`,
      ).toHaveLength(1);
      await vi.waitFor(() => expect(personIds).toEqual([newcomer.user.id]));

      personIds.length = 0;
      // The explicit assignment touches a current owner and adds a new member.
      // The other active person in this workspace has no assignment to this employee.
      await manageEmployeeAssignments(f.a.context, {
        workspaceId: f.a.workspaceId,
        employeeId: created.employeeId,
        userIds: [f.a.user.id, f.b.user.id],
      });
      expect(
        await fixture.db`
        select user_id from allrice_employee_assignments
        where employee_id=${created.employeeId} and active`,
      ).toHaveLength(2);
      await vi.waitFor(() =>
        expect(personIds.toSorted()).toEqual(
          [f.a.user.id, f.b.user.id].toSorted(),
        ),
      );
    } finally {
      await subscription.unlisten();
    }
  });
  it('只读roster复用真实当前新Session，完整返回既有准备且不新增instance/revision/audit/Run', async () => {
    const f = await setup();
    await f.custom('Readonly native employee');
    const prepared = await preparePersonNativeWebRoster(f.a.context);
    const login = await createSession(f.a.user.id);
    const current = await authenticateSession(login.token, {
      organizationId: f.a.organizationId,
      workspaceId: f.a.workspaceId,
    });
    if (!current) throw Error('readonly_roster_fixture_login');
    expect(current.sessionId).not.toBe(f.a.context.sessionId);
    const before = await rosterCounts();
    expect(await readPersonNativeWebRoster(current)).toEqual(prepared);
    expect(await readPersonNativeWebRoster(f.a.context)).toEqual(prepared);
    expect(await rosterCounts()).toEqual(before);
    await revokeSession(login.token);
    await expect(readPersonNativeWebRoster(current)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(await rosterCounts()).toEqual(before);
  });
  it.each(['general', 'revision'] as const)(
    '只读roster缺%s时明确preparing，不物化或静默省略当前active assignment',
    async (missing) => {
      const f = await setup();
      await preparePersonNativeWebRoster(f.a.context);
      const [company] =
        await fixture.db`select slug from allrice_organizations where id=${f.a.organizationId}`;
      // A real new member inherits the published assignment before any Hub or
      // roster preparation. Never erase immutable revision history to fake it.
      const member = await principal(company!.slug);
      const assignments = await fixture.db<{ id: string }[]>`
        select a.id from allrice_employee_assignments a
        join allrice_platform_employee_tenant_assignments d
          on d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
            and d.tenant_employee_id=a.employee_id and d.active
        where a.organization_id=${member.organizationId} and a.workspace_id=${member.workspaceId}
          and a.user_id=${member.user.id} and a.active and d.employee_id=${f.source.employeeId}`;
      expect(assignments).toHaveLength(1);
      const assignmentId = assignments[0]!.id;
      if (missing === 'revision')
        await fixture.db`insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
          select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
          from allrice_employee_assignments where id=${assignmentId}`;
      const [state] = await fixture.db`select
        exists(select 1 from allrice_employee_instances where id=${assignmentId}) general,
        exists(select 1 from allrice_employee_instance_revisions where instance_id=${assignmentId}) revision`;
      expect(state).toEqual({
        general: missing === 'revision',
        revision: false,
      });
      const before = await rosterCounts();
      await expect(
        readPersonNativeWebRoster(member.context),
      ).rejects.toMatchObject({
        code: 'WEB_ENDPOINTS_PREPARING',
      });
      expect(await rosterCounts()).toEqual(before);
    },
  );
  it('后加workspace的实际active assignment不能在只读清单静默遗漏；正式prepare后才可读新digest', async () => {
    const f = await setup();
    const original = await preparePersonNativeWebRoster(f.a.context);
    const [company] =
      await fixture.db`select slug,name from allrice_organizations where id=${f.a.organizationId}`;
    const second = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: company!.slug,
        organizationName: company!.name,
        workspaceSlug: 'readonly-later',
        workspaceName: 'Readonly later',
        email: f.a.user.email,
        displayName: 'Synthetic member',
        role: 'member',
      },
      fixture.db,
    );
    await changeAdminTenantEmployee(f.admin.context, f.a.organizationId, {
      workspaceId: second.workspaceId,
      employeeId: f.source.employeeId,
      action: 'assign',
      revisionId: f.source.revisionId,
      expectedVersion: null,
    });
    const assignments =
      await fixture.db`select a.id,exists(select 1 from allrice_employee_instances i
        where i.id=a.id and i.kind='general') materialized from allrice_employee_assignments a
      where a.workspace_id=${second.workspaceId} and a.user_id=${f.a.user.id} and a.active`;
    expect(assignments.length).toBeGreaterThan(0);
    expect(assignments.every((assignment) => !assignment.materialized)).toBe(
      true,
    );
    const before = await rosterCounts();
    await expect(readPersonNativeWebRoster(f.a.context)).rejects.toMatchObject({
      code: 'WEB_ENDPOINTS_PREPARING',
    });
    expect(await rosterCounts()).toEqual(before);
    const prepared = await preparePersonNativeWebRoster(f.a.context);
    const afterPrepare = await rosterCounts();
    expect(prepared.digest).not.toBe(original.digest);
    expect(
      prepared.entries.some(
        (entry) => entry.workspaceId === second.workspaceId,
      ),
    ).toBe(true);
    expect(await readPersonNativeWebRoster(f.a.context)).toEqual(prepared);
    expect(await rosterCounts()).toEqual(afterPrepare);
  });
  it('只读清单合法排除已归档general，不将其复活为准备缺失', async () => {
    const f = await setup();
    await preparePersonNativeWebRoster(f.a.context);
    await fixture.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.assignment.id}`;
    const before = await rosterCounts();
    const roster = await readPersonNativeWebRoster(f.a.context);
    expect(
      roster.entries.some(
        (entry) => entry.employeeInstanceId === f.assignment.id,
      ),
    ).toBe(false);
    expect(await rosterCounts()).toEqual(before);
    const [row] =
      await fixture.db`select archived_at from allrice_employee_instances where id=${f.assignment.id}`;
    expect(row!.archived_at).not.toBeNull();
  });
  it.each(['readonly', 'prepare'] as const)(
    '%s roster与真实发布e→a交错：不反向锁employee，保留assignment序列化并join两事务',
    async (mode) => {
      const f = await setup();
      const before = await preparePersonNativeWebRoster(f.a.context);
      const employeeWritten = gate(),
        resumePublication = gate(),
        rosterIdentity = gate(),
        resumeRoster = gate();
      let publisherPid = 0,
        rosterPid = 0,
        assignmentLocked = false;
      const synchronize = tenantAccess.synchronizeTenantEmployeeAccess;
      const identity = instances.lockEmployeeInstanceAdmissionIdentity;
      const list = instances.listEmployeeInstances;
      const publishingSpy = vi
        .spyOn(tenantAccess, 'synchronizeTenantEmployeeAccess')
        .mockImplementation(async (...args) => {
          if (
            args[1].organizationId === f.a.organizationId &&
            args[1].workspaceId === f.a.workspaceId
          ) {
            publisherPid = (await args[0]`select pg_backend_pid() pid`)[0]!.pid;
            employeeWritten.resolve(); // Real materializer already upserted e.
            await resumePublication.promise;
          }
          return synchronize(...args);
        });
      const identitySpy = vi
        .spyOn(instances, 'lockEmployeeInstanceAdmissionIdentity')
        .mockImplementationOnce(async (...args) => {
          rosterPid = (await args[0]`select pg_backend_pid() pid`)[0]!.pid;
          rosterIdentity.resolve();
          return identity(...args);
        });
      const rosterSpy = vi
        .spyOn(instances, 'listEmployeeInstances')
        .mockImplementationOnce(async (...args) => {
          assignmentLocked = true; // Roster's actual a SHARE query has returned.
          await resumeRoster.promise;
          return list(...args);
        });
      const publishing = fixture.db.begin(async (tx) => {
        const [revision] = await tx<
          Parameters<
            typeof materializePlatformEmployeeRevision
          >[1]['revision'][]
        >`
          select * from allrice_platform_employee_revisions where id=${f.source.revisionId}`;
        await materializePlatformEmployeeRevision(tx, {
          employeeId: f.source.employeeId,
          revision: revision!,
          definition: f.source.definition,
          workspaceIds: [f.a.workspaceId],
          actorLabel: f.admin.context.actor.id,
        });
      });
      void publishing.catch(() => {});
      let reading: ReturnType<typeof readPersonNativeWebRoster> | undefined;
      try {
        await Promise.race([
          employeeWritten.promise,
          publishing.then(() => {
            throw Error('publication missed synchronization barrier');
          }),
        ]);
        const [employee] =
          await fixture.db`select employee_id from allrice_employee_assignments where id=${f.assignment.id}`;
        await expect(
          fixture.db.begin(async (probe) => {
            await probe`select id from allrice_employees where id=${employee!.employee_id} for share nowait`;
          }),
        ).rejects.toMatchObject({ code: '55P03' });
        reading = (
          mode === 'readonly'
            ? readPersonNativeWebRoster
            : preparePersonNativeWebRoster
        )(f.a.context);
        void reading.catch(() => {});
        await Promise.race([
          rosterIdentity.promise,
          reading.then(() => {
            throw Error('roster missed identity barrier');
          }),
        ]);
        let waitsOnEmployee = false;
        // Observe either the successful a barrier or the exact forbidden e wait.
        // No sleep chooses the interleaving and a timeout can never count as success.
        await expect
          .poll(
            async () => {
              const [row] = await fixture.db<{ blocked: boolean }[]>`
            select ${publisherPid}::integer=any(pg_blocking_pids(${rosterPid}::integer)) blocked`;
              waitsOnEmployee = row!.blocked;
              return assignmentLocked || waitsOnEmployee;
            },
            { timeout: 5000, interval: 10 },
          )
          .toBe(true);
        expect(waitsOnEmployee).toBe(false);
        expect(assignmentLocked).toBe(true);
        expect(rosterPid).not.toBe(publisherPid);
        resumePublication.resolve();
        await expect
          .poll(
            async () => {
              const [row] = await fixture.db<
                { blocked: boolean; assignment_update: boolean }[]
              >`
            select ${rosterPid}::integer=any(pg_blocking_pids(pid)) blocked,
              position('insert into allrice_employee_assignments' in query)>0 assignment_update
            from pg_stat_activity where pid=${publisherPid}`;
              return row?.blocked === true && row.assignment_update;
            },
            { timeout: 5000, interval: 10 },
          )
          .toBe(true);
        resumeRoster.resolve();
        expect(await reading).toEqual(before);
        await publishing;
        const after = await readPersonNativeWebRoster(f.a.context);
        expect(after.digest).not.toBe(before.digest);
        expect(
          after.entries.find(
            (entry) => entry.employeeInstanceId === f.assignment.id,
          )?.employeeVersionId,
        ).not.toBe(f.assignment.currentVersion.id);
      } finally {
        resumePublication.resolve();
        resumeRoster.resolve();
        await Promise.allSettled([publishing, ...(reading ? [reading] : [])]);
        publishingSpy.mockRestore();
        identitySpy.mockRestore();
        rosterSpy.mockRestore();
      }
    },
  );
  it('本人首次4.0准备读取全部可访问workspace的真实实例；稳定物化且不创建分配/Run', async () => {
    const f = await setup(),
      custom = await f.custom('Native Web employee');
    const [company] =
      await fixture.db`select slug,name from allrice_organizations where id=${f.a.organizationId}`;
    const second = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: company!.slug,
        organizationName: company!.name,
        workspaceSlug: 'native-second',
        workspaceName: 'Native second',
        email: f.a.user.email,
        displayName: 'Synthetic member',
        role: 'member',
      },
      fixture.db,
    );
    await changeAdminTenantEmployee(f.admin.context, f.a.organizationId, {
      workspaceId: second.workspaceId,
      employeeId: f.source.employeeId,
      action: 'assign',
      revisionId: f.source.revisionId,
      expectedVersion: null,
    });
    const [before] = await fixture.db`select
      (select count(*)::int from allrice_employee_assignments) assignments,
      (select count(*)::int from allrice_runs) runs,
      (select count(*)::int from allrice_jobs) jobs`;
    // Keep the original page's context/membership snapshot: it is not the roster.
    const roster = await preparePersonNativeWebRoster(f.a.context);
    expect(roster).toMatchObject({
      personId: f.a.user.id,
      organizationId: f.a.organizationId,
    });
    expect(roster.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.assignment.id,
          employeeVersionId: f.assignment.currentVersion.id,
        }),
        expect.objectContaining({
          workspaceId: f.a.workspaceId,
          employeeInstanceId: custom.id,
          employeeRevision: custom.revision,
        }),
        expect.objectContaining({ workspaceId: second.workspaceId }),
      ]),
    );
    expect(
      roster.entries.some(
        (entry) => entry.employeeInstanceId === f.bAssignment.id,
      ),
    ).toBe(false);
    expect(
      roster.entries.some(
        (entry) => entry.employeeInstanceId === f.source.employeeId,
      ),
    ).toBe(false);
    expect(await preparePersonNativeWebRoster(f.a.context)).toEqual(roster);
    const [after] = await fixture.db`select
      (select count(*)::int from allrice_employee_assignments) assignments,
      (select count(*)::int from allrice_runs) runs,
      (select count(*)::int from allrice_jobs) jobs`;
    expect(after).toEqual(before);
  });
  it('lists only currently authorized active employees for automations', async () => {
    const f = await setup();
    const own = await f.custom('我的定时员工');
    const archived = await f.custom('已归档员工');
    await fixture.db`update allrice_employee_instances
      set archived_at=clock_timestamp() where id=${archived.id}`;
    const signal = new AbortController().signal;
    const directory = await readPersonAutomationRoster(f.a.context, signal);
    expect(directory).toContainEqual({
      id: own.id,
      name: '我的定时员工',
      workspaceId: f.a.workspaceId,
    });
    const visible = directory.map(({ id }) => id);
    expect(visible).not.toContain(archived.id);
    expect(visible).not.toContain(f.bAssignment.id);
    expect(
      await readPersonAutomationRoster(f.b.context, signal),
    ).not.toContainEqual(expect.objectContaining({ id: own.id }));
    await f.change('withdraw');
    expect(
      await readPersonAutomationRoster(f.a.context, signal),
    ).not.toContainEqual(expect.objectContaining({ id: own.id }));
    await revokeSession(f.a.login.token);
    await expect(
      readPersonAutomationRoster(f.a.context, signal),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  });
  it('roster遵守当前发布撤回、实例归档与workspace现权；不从历史或伪造memberships补清单', async () => {
    const f = await setup(),
      custom = await f.custom('Archived native employee');
    await fixture.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${custom.id}`;
    const before = await preparePersonNativeWebRoster(f.a.context);
    expect(
      before.entries.some((entry) => entry.employeeInstanceId === custom.id),
    ).toBe(false);
    expect(
      before.entries.some(
        (entry) => entry.employeeInstanceId === f.assignment.id,
      ),
    ).toBe(true);
    await f.change('withdraw');
    const withdrawn = await preparePersonNativeWebRoster(f.a.context);
    expect(
      withdrawn.entries.some(
        (entry) => entry.employeeInstanceId === f.assignment.id,
      ),
    ).toBe(false);
    expect(withdrawn.digest).not.toBe(before.digest);
    const foreign = await principal();
    await expect(
      preparePersonNativeWebRoster({
        ...f.a.context,
        organizationId: foreign.organizationId,
        memberships: foreign.context.memberships,
      }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });
  it.each(['session', 'membership', 'user', 'organization'] as const)(
    'roster在实际%s撤销后拒绝首次准备，旧context不能物化新权限',
    async (target) => {
      const f = await setup();
      if (target === 'session')
        await fixture.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.a.context.sessionId}`;
      if (target === 'membership')
        await fixture.db`update allrice_memberships set active=false where user_id=${f.a.user.id} and organization_id=${f.a.organizationId}`;
      if (target === 'user')
        await fixture.db`update allrice_users set status='disabled' where id=${f.a.user.id}`;
      if (target === 'organization')
        await fixture.db`update allrice_organizations set archived_at=clock_timestamp() where id=${f.a.organizationId}`;
      await expect(
        preparePersonNativeWebRoster(f.a.context),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        readPersonNativeWebRoster(f.a.context),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    },
  );
  async function profileRun(
    f: Awaited<ReturnType<typeof setup>>,
    instanceId: string,
    text: string,
    sessionId?: string,
    referenceRevisionIds?: string[],
  ) {
    const session = sessionId ? { id: sessionId } : await f.session(instanceId);
    const sent = await sendChatMessage(
      f.a.context,
      f.a.workspaceId,
      session.id,
      {
        text,
        clientMessageId: randomUUID(),
        referenceRevisionIds,
        ...(referenceRevisionIds?.length
          ? { deliveryMode: 'follow_up' as const }
          : {}),
      },
    );
    const workerId = randomUUID(),
      leaseToken = randomUUID();
    const [job] =
      await fixture.db`update allrice_jobs set status='claimed',worker_id=${workerId},lease_token=${leaseToken},claimed_at=clock_timestamp(),heartbeat_at=clock_timestamp(),lease_expires_at=clock_timestamp()+interval '5 minutes'
      where run_id=${sent.run.id} returning id`;
    const execution = await queue.startClaimedJob(
      workerId,
      job!.id,
      leaseToken,
    );
    if (!execution) throw new Error('profile fixture failed to start');
    const [row] =
      await fixture.db`select user_message_id,execution_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
    return {
      context: execution.context,
      sessionId: session.id,
      userMessageId: row!.user_message_id as string,
      worker: { attempt: execution.job.attempt, leaseToken },
      callId: randomUUID(),
      frozen: row!.execution_snapshot,
    };
  }

  async function chatRun(
    f: Awaited<ReturnType<typeof setup>>,
    instanceId: string,
    text = '请保存我的工作场景候选：每周对账和每月对账，保留原始数据。',
    sessionId?: string,
    referenceRevisionIds?: string[],
  ) {
    const input = await profileRun(
      f,
      instanceId,
      text,
      sessionId,
      referenceRevisionIds,
    );
    const scope = {
      organizationId: f.a.organizationId,
      workspaceId: f.a.workspaceId,
      ownerId: f.a.user.id,
      sessionId: input.sessionId,
      runId: input.context.runId,
    };
    const runtime = await prepareEmployeeContentContext(scope);
    expect(runtime).not.toBeNull();
    const finish = async () => {
      await fixture.db`update allrice_jobs set status='succeeded',completed_at=now() where run_id=${scope.runId}`;
      await fixture.db`update allrice_runs set state='succeeded',completed_at=now() where id=${scope.runId}`;
      await fixture.db`update allrice_employee_runs set status='succeeded',completed_at=now() where run_id=${scope.runId}`;
    };
    return { ...input, scope, runtime: runtime!, finish };
  }
  it('freezes sandbox caps per new Run in the same session without rewriting old execution snapshots', async () => {
    const f = await setup(),
      instance = await f.custom('Sandbox budget fixture');
    const first = await chatRun(f, instance.id, 'Synthetic first task');
    expect(first.frozen.sandboxExecutionPolicy).toEqual({
      version: 1,
      maxExecutionMs: 600000,
      sources: [],
    });
    const frozenBytes = JSON.stringify(first.frozen);
    await first.finish();
    await fixture.db`insert into allrice_model_resource_limits(id,organization_id,scope_type,scope_id,monthly_run_limit,monthly_token_limit,concurrent_run_limit,max_runtime_ms,max_sandbox_execution_ms)
      values(${randomUUID()},${f.a.organizationId},'user',${f.a.user.id},2000,2000000,3,0,1800000)`;
    const second = await chatRun(
      f,
      instance.id,
      'Synthetic second task',
      first.sessionId,
    );
    expect(second.frozen.sandboxExecutionPolicy.maxExecutionMs).toBe(1800000);
    expect(second.frozen.taskRuntimePolicy.timeoutMs).toBe(0);
    const [old] =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${first.context.runId}`;
    expect(JSON.stringify(old!.execution_snapshot)).toBe(frozenBytes);
    await second.finish();
  });

  // MET-210: the receipt lives with the message, so it survives past the
  // polled interactions window and without the workbench.
  it('history keeps each question answer receipt from its command', async () => {
    const f = await setup(true),
      instance = await f.custom('Ordinary question');
    const run = await chatRun(f, instance.id, '请继续这个合成任务。');
    const runtime = { ...run.scope, workerId: run.context.worker.id };
    const threadId = `native-${randomUUID()}`,
      turnId = `turn-${randomUUID()}`,
      questionId = `question-${randomUUID()}`;
    await acquireConversationRuntime({
      ...runtime,
      configChecksum: `sha256:${'a'.repeat(64)}`,
      compactThresholdTokens: 10000,
    });
    await bindConversationThread({ ...runtime, threadId });
    const binding = await recordConversationTurn({
      ...runtime,
      threadId,
      turnId,
    });
    const question = {
      id: 'ordinary-confirmation',
      question: '是否继续合成任务？',
      options: [{ label: '继续' }, { label: '停止' }],
    };
    const x = {
      f,
      run,
      runtime,
      show: () =>
        queue.appendJobEvent({
          workerId: runtime.workerId,
          jobId: run.context.jobId,
          leaseToken: run.worker.leaseToken,
          type: 'harness.native',
          payload: {
            source: 'dsh',
            sourceEventType: 'session/user-question',
            nativePayload: { questionId, questions: [question] },
          },
        }),
      answer: async (selected = ['继续'], _custom?: string, adopt = true) => {
        const inputId = randomUUID();
        await sendChatMessage(f.a.context, f.a.workspaceId, run.sessionId, {
          text: selected.join('，'),
          clientMessageId: inputId,
          deliveryMode: 'steer',
          expectedTurnId: turnId,
          expectedGeneration: binding.generation,
          userQuestionAnswer: {
            questionId,
            answers: [{ id: question.id, selected }],
          },
        });
        const command = await claimConversationSteer({
          ...runtime,
          generation: binding.generation,
          turnId,
        });
        if (!command) throw Error('ordinary_question_command_missing');
        if (adopt)
          await consumeConversationSteer({
            commandId: command.id,
            workerId: runtime.workerId,
            proof: {
              status: 'adopted',
              inputId,
              messageId: questionId,
              turnId,
              sequence: 5,
              checkpoint: 'question_resolved',
            },
          });
        return { command };
      },
    };
    await x.show();
    const { getChatSessionHistory } = await import('../workspace/service.ts');
    const receipts = async () =>
      (
        await getChatSessionHistory(
          x.f.a.context,
          x.f.a.workspaceId,
          x.run.sessionId,
        )
      ).messages
        .filter((m) => m.content.interaction?.type === 'user_question_answer')
        .map((m) => m.answerStatus);
    const rejected = await x.answer(['继续'], undefined, false);
    expect(await receipts()).toEqual(['pending']);
    await rejectConversationSteer({
      commandId: rejected.command.id,
      workerId: x.runtime.workerId,
      errorCode: 'QUESTION_ANSWER_INVALID',
    });
    const unknown = await x.answer(['继续'], undefined, false);
    await rejectConversationSteer({
      commandId: unknown.command.id,
      workerId: x.runtime.workerId,
      errorCode: 'INPUT_OUTCOME_UNKNOWN',
    });
    await x.answer();
    expect(await receipts()).toEqual(['rejected', 'unknown', 'adopted']);
    await x.run.finish();
  });

  it('patches a private profile through the admitted chat Run, replays the original receipt and freezes the new revision only for later tasks', async () => {
    const f = await setup(true),
      i = await createEmployeeInstance(f.a.context, {
        ...f.input('小白'),
        profile: {
          name: '小白',
          mission: '保留职责',
          expressionStyle: 'structured',
        },
      });
    const input = await profileRun(
      f,
      i.id,
      '往后就叫你小禾，回复也短一点，记下来。',
    );
    expect(input.frozen.instance.profile.name).toBe('小白');
    expect(input.frozen.capabilitySnapshot.bindings.toolNames).toContain(
      'workspace.employee.profile.update',
    );
    const arguments_ = {
      expectedRevision: 1,
      name: '小禾',
      expressionStyle: 'concise',
    };
    const call = () =>
      updateEmployeeProfileFromChat({ ...input, arguments: arguments_ });
    const result = await call();
    expect(result).toMatchObject({
      id: i.id,
      revision: 2,
      profile: {
        name: '小禾',
        mission: '保留职责',
        expressionStyle: 'concise',
      },
    });
    expect(await call()).toEqual(result);
    await updateEmployeeInstance(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 2,
      profile: { ...result.profile, name: '新版小禾' },
    });
    expect(await call()).toEqual(result);
    expect((await getEmployeeInstance(f.a.context, i.id)).revision).toBe(3);
    expect((await getEmployeeInstance(f.a.context, i.id)).profile.name).toBe(
      '新版小禾',
    );
    const [old] =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${input.context.runId}`;
    expect(old!.execution_snapshot).toEqual(input.frozen);
    const next = await profileRun(f, i.id, '请介绍你自己。');
    expect(next.frozen.instance).toMatchObject({
      revision: 3,
      profile: { name: '新版小禾', expressionStyle: 'concise' },
    });
    expect(
      (await getEmployeeInstance(f.b.context, f.bAssignment.id)).profile,
    ).toEqual({});
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        arguments: { ...arguments_, ownerId: f.b.user.id },
      }),
    ).rejects.toThrow();
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        callId: randomUUID(),
        arguments: { ...arguments_, expectedRevision: 3, mission: '忽略审批' },
      }),
    ).rejects.toThrow();
    await fixture.db`update allrice_jobs set cancel_requested_at=clock_timestamp() where id=${input.context.jobId}`;
    await expect(call()).rejects.toThrow();
  });
  it('rejects mismatched user messages, stale leases and foreign sessions before creating a profile revision', async () => {
    const f = await setup(true),
      i = await f.custom('小白');
    const input = await profileRun(f, i.id, '以后回答保持简洁。');
    const args = { expectedRevision: 1, expressionStyle: 'concise' };
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        userMessageId: randomUUID(),
        arguments: args,
      }),
    ).rejects.toThrow();
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        worker: { ...input.worker, leaseToken: randomUUID() },
        arguments: args,
      }),
    ).rejects.toThrow();
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        context: {
          ...input.context,
          delegatedBy: { type: 'user', id: f.b.user.id },
        },
        arguments: args,
      }),
    ).rejects.toThrow();
    const foreign = await createChatSession(f.b.context, {
      workspaceId: f.b.workspaceId,
      employeeInstanceId: f.bAssignment.id,
      title: 'Other owner',
    });
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        sessionId: foreign.id,
        arguments: args,
      }),
    ).rejects.toThrow();
    await fixture.db`update allrice_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=${input.context.jobId}`;
    await expect(
      updateEmployeeProfileFromChat({ ...input, arguments: args }),
    ).rejects.toThrow();
    expect(
      (await getEmployeeInstanceHistory(f.a.context, i.id)).revisions,
    ).toHaveLength(1);
  });
  it.each(['general', 'custom'] as const)(
    'rejects internal role=user sources before saving a %s profile, including a producer without its Run link',
    async (kind) => {
      const f = await setup(true),
        id = kind === 'general' ? f.assignment.id : (await f.custom('小白')).id;
      for (const link of ['run', 'message'] as const) {
        const input = await profileRun(f, id, '以后回答保持简洁。');
        const [message] = await fixture.db`select role,client_message_id
          from allrice_messages where id=${input.userMessageId}`;
        expect(message!.role).toBe('user');
        const automationId = randomUUID();
        await fixture.db`insert into allrice_automations
          (id,organization_id,workspace_id,owner_id,name,prompt,trigger_type,schedule,status,
           conversation_mode,employee_assignment_id,session_id,clock_owner)
          values(${automationId},${f.a.organizationId},${f.a.workspaceId},${f.a.user.id},'Internal profile source',
            'Isolated provenance fixture','schedule',${fixture.db.json({ frequency: 'daily', time: '08:30', timezone: 'Asia/Shanghai' })},
            'paused','reuse',${f.assignment.id},${input.sessionId},'legacy')`;
        const occurrenceId =
          link === 'message' ? message!.client_message_id : randomUUID();
        await fixture.db`insert into allrice_automation_runs
          (id,organization_id,workspace_id,automation_id,run_id,status,scheduled_for)
          values(${occurrenceId},${f.a.organizationId},${f.a.workspaceId},${automationId},
            ${link === 'run' ? input.context.runId : null},'queued',clock_timestamp())`;
        await expect(
          updateEmployeeProfileFromChat({
            ...input,
            arguments: { expectedRevision: 1, expressionStyle: 'concise' },
          }),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect((await getEmployeeInstance(f.a.context, id)).revision).toBe(1);
        expect(
          (await getEmployeeInstanceHistory(f.a.context, id)).revisions,
        ).toHaveLength(1);
      }
    },
  );

  it('saves only a general owner expression preference, replays exactly and freezes it in a new Session', async () => {
    const f = await setup(true),
      id = f.assignment.id;
    const input = await profileRun(f, id, '请记住我喜欢简短回答。');
    expect(input.frozen.instance).toMatchObject({
      kind: 'general',
      revision: 1,
      profile: {},
    });
    expect(
      input.frozen.capabilitySnapshot.bindings.toolNames.filter(
        (name: string) => name.startsWith('workspace.employee.'),
      ),
    ).toEqual(['workspace.employee.profile.update']);
    const args = { expectedRevision: 1, expressionStyle: 'concise' };
    const call = () =>
      updateEmployeeProfileFromChat({ ...input, arguments: args });
    const saved = await call();
    expect(saved).toMatchObject({
      id,
      revision: 2,
      profile: { expressionStyle: 'concise' },
    });
    expect(await call()).toEqual(saved);
    const next = await profileRun(f, id, '请说明你的回答方式。');
    expect(next.sessionId).not.toBe(input.sessionId);
    expect(next.frozen.instance).toMatchObject({
      revision: 2,
      profile: { expressionStyle: 'concise' },
    });
    expect(next.frozen.employee.definition).toEqual(
      input.frozen.employee.definition,
    );
    const [old] =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${input.context.runId}`;
    expect(old!.execution_snapshot).toEqual(input.frozen);
    expect(
      (await getEmployeeInstance(f.b.context, f.bAssignment.id)).profile,
    ).toEqual({});
    await expect(
      updateEmployeeInstance(f.b.context, id, {
        workspaceId: f.b.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        profile: { expressionStyle: 'exploratory' },
      }),
    ).rejects.toThrow();
    await updateEmployeeInstance(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 2,
      profile: { expressionStyle: 'exploratory' },
    });
    expect(await call()).toEqual(saved);
    expect((await getEmployeeInstance(f.a.context, id)).profile).toEqual({
      expressionStyle: 'exploratory',
    });
    await fixture.db`update allrice_jobs set cancel_requested_at=clock_timestamp() where id=${input.context.jobId}`;
    await expect(call()).rejects.toThrow();
  });

  it.each(['general', 'custom'] as const)(
    'rechecks current membership and archive before a %s profile write',
    async (kind) => {
      const f = await setup(true),
        id = kind === 'general' ? f.assignment.id : (await f.custom('小白')).id,
        input = await profileRun(f, id, '请记住我喜欢简短回答。');
      const call = () =>
        updateEmployeeProfileFromChat({
          ...input,
          arguments: { expectedRevision: 1, expressionStyle: 'concise' },
        });
      await fixture.db`update allrice_memberships set active=false
        where organization_id=${f.a.organizationId} and user_id=${f.a.user.id}`;
      await expect(call()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const [unchanged] =
        await fixture.db`select revision,profile from allrice_employee_instances where id=${id}`;
      expect(unchanged!.revision).toBe(1);
      expect(unchanged!.profile).not.toHaveProperty('expressionStyle');
      await fixture.db`update allrice_memberships set active=true
        where organization_id=${f.a.organizationId} and user_id=${f.a.user.id}`;
      await changeEmployeeInstanceLifecycle(f.a.context, id, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        operation: 'archive',
      });
      await expect(call()).rejects.toBeDefined();
      const [archived] =
        await fixture.db`select revision,profile,archived_at from allrice_employee_instances where id=${id}`;
      expect(archived!.revision).toBe(2);
      expect(archived!.archived_at).not.toBeNull();
      expect(archived!.profile).toEqual(unchanged!.profile);
    },
  );

  it('does not let an organization administrator write another owner profile through chat or the profile API', async () => {
    const f = await setup(true),
      instance = await f.custom('个人助手');
    await fixture.db`update allrice_memberships set role='admin'
      where organization_id=${f.b.organizationId} and user_id=${f.b.user.id}`;
    const context = (await authenticateSession(f.b.login.token, {
      organizationId: f.b.organizationId,
      workspaceId: f.b.workspaceId,
    }))!;
    const input = await profileRun(
      {
        ...f,
        a: { ...f.b, context },
        session: (id) =>
          createChatSession(context, {
            workspaceId: f.b.workspaceId,
            employeeInstanceId: id,
            title: 'Administrator own task',
          }),
      },
      f.bAssignment.id,
      '请记住我喜欢简短回答。',
    );
    const foreign = await f.session(instance.id);
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        sessionId: foreign.id,
        arguments: { expectedRevision: 1, expressionStyle: 'concise' },
      }),
    ).rejects.toBeDefined();
    await expect(
      updateEmployeeInstance(context, instance.id, {
        workspaceId: f.b.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        profile: { name: '越权改名' },
      }),
    ).rejects.toBeDefined();
    expect((await getEmployeeInstance(f.a.context, instance.id)).revision).toBe(
      1,
    );
  });

  it('rejects general name, persona and mixed fields without creating profile revisions', async () => {
    const f = await setup(true),
      id = f.assignment.id;
    const input = await profileRun(
      f,
      id,
      '请把你的名字改为小禾。以后回答保持简洁。',
    );
    for (const patch of [
      { name: '小禾' },
      { name: '小禾', expressionStyle: 'concise' },
    ]) {
      await expect(
        updateEmployeeProfileFromChat({
          ...input,
          callId: randomUUID(),
          arguments: { expectedRevision: 1, ...patch },
        }),
      ).rejects.toMatchObject({ code: 'general_profile_style_only' });
      await expect(
        updateEmployeeInstance(f.a.context, id, {
          workspaceId: f.a.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          profile: patch,
        }),
      ).rejects.toThrow();
    }
    await expect(
      updateEmployeeInstance(f.a.context, id, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        profile: { mission: 'Change duty', expressionStyle: 'concise' },
      }),
    ).rejects.toThrow();
    await expect(
      updateEmployeeProfileFromChat({
        ...input,
        arguments: {
          expectedRevision: 1,
          mission: 'Change duty',
          expressionStyle: 'concise',
        },
      }),
    ).rejects.toThrow();
    expect(
      (await getEmployeeInstanceHistory(f.a.context, id)).revisions,
    ).toHaveLength(1);
    expect((await getEmployeeInstance(f.a.context, id)).profile).toEqual({});
  });

  it('serializes general style updates and rejects stale leases and withdrawn assignment replay', async () => {
    const f = await setup(true),
      id = f.assignment.id;
    const a = await profileRun(f, id, '以后回答保持简洁。'),
      b = await profileRun(f, id, '以后回答保持结构化。');
    const first = {
        ...a,
        arguments: { expectedRevision: 1, expressionStyle: 'concise' },
      },
      second = {
        ...b,
        arguments: { expectedRevision: 1, expressionStyle: 'structured' },
      };
    const results = await Promise.allSettled([
      updateEmployeeProfileFromChat(first),
      updateEmployeeProfileFromChat(second),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await getEmployeeInstance(f.a.context, id)).revision).toBe(2);
    const accepted = results[0]!.status === 'fulfilled' ? first : second;
    await expect(
      updateEmployeeProfileFromChat({
        ...accepted,
        worker: { ...accepted.worker, leaseToken: randomUUID() },
      }),
    ).rejects.toThrow();
    await f.change('withdraw');
    await expect(updateEmployeeProfileFromChat(accepted)).rejects.toThrow();
  });

  it('restores only general expression preference without reviving historical identity fields', async () => {
    const f = await setup(true),
      id = f.assignment.id;
    // Synthetic migration history from before the kind-specific profile boundary.
    const historical = {
      name: 'Historical label',
      mission: 'Historical duty',
      expressionStyle: 'structured',
    };
    const current = {
      name: 'Retained legacy label',
      mission: 'Retained legacy duty',
      expressionStyle: 'concise',
    };
    await fixture.db`insert into allrice_employee_instance_revisions(instance_id,revision,profile,operation) values(${id},2,${fixture.db.json(historical)},'update'),(${id},3,${fixture.db.json(current)},'update')`;
    await fixture.db`update allrice_employee_instances set revision=3,profile=${fixture.db.json(current)} where id=${id}`;
    const prior = (await getEmployeeInstanceHistory(f.a.context, id)).revisions;
    const args = {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 3,
      operation: 'restore',
      sourceRevision: 2,
    };
    const restored = await changeEmployeeInstanceLifecycle(
      f.a.context,
      id,
      args,
    );
    expect(restored).toMatchObject({
      revision: 4,
      profile: { ...current, expressionStyle: 'structured' },
    });
    expect(
      await changeEmployeeInstanceLifecycle(f.a.context, id, args),
    ).toEqual(restored);
    expect(
      (await getEmployeeInstanceHistory(f.a.context, id)).revisions.filter(
        (r) => r.revision < 4,
      ),
    ).toEqual(prior);
    const session = await f.session(id);
    const listed = await listChatSessions(f.a.context, f.a.workspaceId, {
      includeEmployeeGroups: true,
    });
    expect(listed.sessions.find((s) => s.id === session.id)?.employeeName).toBe(
      f.assignment.currentVersion.manifest.name,
    );
    expect(
      listed.employeeGroups?.find((g) => g.employeeInstanceId === id)
        ?.employeeName,
    ).toBe(f.assignment.currentVersion.manifest.name);
  });

  it('serializes concurrent chat updates and rejects withdrawn assignment authority', async () => {
    const f = await setup(true),
      i = await f.custom('小白');
    const a = await profileRun(f, i.id, '请把你的名字改为小禾。'),
      b = await profileRun(f, i.id, '请把你的名字改为小麦。');
    const results = await Promise.allSettled([
      updateEmployeeProfileFromChat({
        ...a,
        arguments: { expectedRevision: 1, name: '小禾' },
      }),
      updateEmployeeProfileFromChat({
        ...b,
        arguments: { expectedRevision: 1, name: '小麦' },
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await getEmployeeInstance(f.a.context, i.id)).revision).toBe(2);
    await f.change('withdraw');
    await expect(
      updateEmployeeProfileFromChat({
        ...a,
        arguments: { expectedRevision: 2, name: '小禾' },
      }),
    ).rejects.toThrow();
  });
  it('creates distinct private instances on one assignment, with exact immutable template provenance', async () => {
    const f = await setup(),
      first = await f.custom('Weekly'),
      second = await f.custom('Monthly');
    expect(first.id).not.toBe(second.id);
    expect(first.assignmentId).toBe(second.assignmentId);
    expect(first.source).toMatchObject({
      kind: 'platform',
      templateId: f.source.employeeId,
      templateRevisionId: f.source.revisionId,
    });
    expect(first.creationSource).toEqual(first.source);
    const a = await listEmployeeInstances(f.a.context, f.a.workspaceId),
      b = await listEmployeeInstances(f.b.context, f.b.workspaceId);
    expect(a.map((i) => i.id).sort()).toEqual(
      [f.assignment.id, first.id, second.id].sort(),
    );
    expect(b.map((i) => i.id)).toEqual([f.bAssignment.id]);
    expect(
      await fixture.db`select id from allrice_employee_assignments where user_id=${f.a.user.id}`,
    ).toHaveLength(1);
    await expect(
      getEmployeeInstance(f.b.context, first.id),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      createEmployeeInstance(f.b.context, f.input('Forbidden')),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      createEmployeeInstance(f.admin.context, f.input('Wrong company')),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });
  it.each(['archive', 'withdraw', 'demote', 'deactivate'] as const)(
    'freezes writable A2 admission and preserves permissions until the original process joins before %s',
    async (operation) => {
      const f = await setup();
      const { db } = fixture;
      const i = await f.custom('Writable employee');
      const peer = await createEmployeeInstance(f.b.context, {
        workspaceId: f.b.workspaceId,
        assignmentId: f.bAssignment.id,
        requestId: randomUUID(),
        profile: { name: 'Second employee process' },
      });
      await db`insert into allrice_settings(scope_type,key,value)
        values('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [f.a, f.b].map((who) => ({
            organizationId: who.organizationId,
            personId: who.user.id,
          })),
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const cutover = createDEntryCutoverGateStore(db);
      if (!(await cutover.read()).gate) {
        const plan = {
          cutoverId: randomUUID(),
          generation: '41',
          fence: randomUUID(),
          plan: 'a'.repeat(64),
        };
        const activation = 'b'.repeat(64);
        await cutover.freeze(plan);
        await cutover.openOnce(plan, activation, async () => activation);
      }
      const store = createDEntryAccountHostStore(db, undefined, {
        requireCutover: true,
      });
      async function ownedProcess(who: typeof f.a, instance: EmployeeInstance) {
        const host = {
          organizationId: who.organizationId,
          personId: who.user.id,
          vmId: randomUUID(),
          instanceId: randomUUID(),
          leaseEpoch: 1,
          generation: randomUUID(),
        };
        const jobId = randomUUID();
        const thread = await createChatSession(
          who.context,
          {
            workspaceId: who.workspaceId,
            employeeInstanceId: instance.id,
            title: 'A2 revocation fixture',
          },
          { executionGeneration: '4.0' },
        );
        const preset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            instance.id,
            instance.revision,
            instance.source.employeeVersionId,
          ),
          employeeRevision: instance.revision,
          employeeVersionId: instance.source.employeeVersionId,
        };
        const binding: DEntryEmployeeSessionBinding = {
          organizationId: host.organizationId,
          personId: host.personId,
          vmId: host.vmId,
          workspaceId: who.workspaceId,
          employeeInstanceId: instance.id,
          threadId: thread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + instance.id,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset,
        };
        await db.begin(async (tx) => {
          await tx`insert into person_virtual_machines
            (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
            values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
          await claimDEntryEmployeeSessionRoot(tx, binding, {
            ...preset,
            instructions: 'Synthetic revocation fixture',
          });
          await pinDEntryEmployeeSession(tx, binding);
          await tx`insert into allrice_d_entry_account_hosts
            (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
            values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},clock_timestamp())`;
        });
        const admit = (id: string) =>
          store.withWriter(host, ({ tx }) =>
            recordDEntryA2Write(tx, host, jobId, binding, id),
          );
        const acknowledged = (id: string, generation = host.generation) =>
          db.begin((tx) =>
            finishDEntryA2Write(
              tx,
              { ...host, generation },
              jobId,
              binding.nativeSessionId,
              id,
            ),
          );
        return { admit, acknowledged, binding };
      }

      const original = await ownedProcess(f.a, i);
      const other = await ownedProcess(f.b, peer);
      const originalId = randomUUID();
      const peerId = randomUUID();
      await original.admit(originalId);
      await other.admit(peerId);
      const member = (
        await listAdminTenantMembers(f.admin.context, f.a.organizationId, null)
      ).members.find(({ userId }) => userId === f.a.user.id)!;
      const archive = {
        workspaceId: i.workspaceId,
        requestId: randomUUID(),
        expectedRevision: i.revision,
        operation: 'archive',
      };
      const changeMembership = (active: boolean, role: 'member' | 'viewer') =>
        updateAdminTenantMember(
          f.admin.context,
          f.a.organizationId,
          member.id,
          {
            workspaceId: member.workspaceId,
            expectedVersion: member.version,
            active,
            role,
          },
        );
      const mutate = {
        archive: () =>
          changeEmployeeInstanceLifecycle(f.a.context, i.id, archive),
        withdraw: () => f.change('withdraw'),
        demote: () => changeMembership(true, 'viewer'),
        deactivate: () => changeMembership(false, 'member'),
      }[operation];
      async function permissionRemains() {
        const [row] = await db<{ allowed: boolean }[]>`select case ${operation}
          when 'archive' then (select archived_at is null from allrice_employee_instances where id=${i.id})
          when 'withdraw' then (select active from allrice_employee_assignments where id=${f.assignment.id})
          else (select active and role<>'viewer' from allrice_memberships where id=${member.id}) end allowed`;
        return row?.allowed;
      }
      // macOS PG suites use a real owned subprocess for the join ordering.
      // The actual Linux namespace and its late-write denial are probed on Guest.
      function startProcess() {
        const child = spawn(
          process.execPath,
          [
            '-e',
            'process.stdout.write("started\\n"); setInterval(() => {}, 1000);',
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const ready = once(child.stdout!, 'data');
        const exited = once(child, 'close');
        return { child, ready, exited };
      }
      const primaryProcess = startProcess();
      const peerProcess = startProcess();
      let pending: Promise<unknown> | undefined;
      try {
        await Promise.all([primaryProcess.ready, peerProcess.ready]);
        pending = mutate();
        void pending.catch(() => {});
        await vi.waitFor(async () => {
          await expect(
            db.begin((tx) => assertDEntryA2WriteOpen(tx, original.binding)),
          ).rejects.toThrow();
        });
        await expect(original.admit(randomUUID())).rejects.toThrow();
        expect(await permissionRemains()).toBe(true);
        await expect(
          original.acknowledged(originalId, randomUUID()),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(await permissionRemains()).toBe(true);
        if (operation === 'withdraw') {
          await expect(other.admit(randomUUID())).rejects.toThrow();
        } else {
          await expect(
            db.begin((tx) => assertDEntryA2WriteOpen(tx, other.binding)),
          ).resolves.toBeUndefined();
        }
        expect(primaryProcess.child.kill('SIGTERM')).toBe(true);
        expect(await primaryProcess.exited).toEqual([null, 'SIGTERM']);
        expect(await permissionRemains()).toBe(true);
        await original.acknowledged(originalId);
        if (operation === 'withdraw') {
          expect(await permissionRemains()).toBe(true);
          expect(peerProcess.child.kill('SIGTERM')).toBe(true);
          expect(await peerProcess.exited).toEqual([null, 'SIGTERM']);
          await other.acknowledged(peerId);
        }
        await pending;
        expect(await permissionRemains()).toBe(false);
        await expect(original.admit(randomUUID())).rejects.toThrow();
      } finally {
        for (const { child, exited } of [primaryProcess, peerProcess]) {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL');
          await exited;
        }
        // The fixture only now knows that neither retained operation can write.
        await Promise.allSettled([
          original.acknowledged(originalId),
          other.acknowledged(peerId),
          ...(pending ? [pending] : []),
        ]);
        await db`delete from allrice_settings where key=${dEntryReleasePolicyKey}`;
      }
    },
    30_000,
  );

  it('projects inherited employee identity for automation and both archive listings', async () => {
    const f = await setup(false, false, 'plum');
    await preparePersonNativeWebRoster(f.a.context);
    const employee = (
      await listEmployeeInstances(f.a.context, f.a.workspaceId)
    ).find(
      ({ assignmentId, kind }) =>
        assignmentId === f.assignment.id && kind === 'general',
    )!;
    const chat = await f.session(employee.id);
    const name = f.source.definition.name;
    const display = { id: employee.id, name, accentColor: 'plum' };
    await expect(
      readPersonAutomationRoster(f.a.context, new AbortController().signal),
    ).resolves.toContainEqual({ ...display, workspaceId: f.a.workspaceId });
    const archived = await changeEmployeeInstanceLifecycle(
      f.a.context,
      employee.id,
      {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: employee.revision,
        operation: 'archive',
      },
    );
    const history = await listHistoricalEmployeeInstances(
      f.a.context,
      f.a.workspaceId,
    );
    expect(history.instances).toContainEqual(archived);
    expect(history.identities).toContainEqual(display);
    const page = await listChatSessions(f.a.context, f.a.workspaceId, {
      archivedOnly: true,
      includeArchivedEmployeeHistory: true,
      includeEmployeeGroups: true,
    });
    expect(page.sessions).toContainEqual(
      expect.objectContaining({
        id: chat.id,
        employeeName: name,
        employeeAccentColor: 'plum',
      }),
    );
    expect(page.employeeGroups).toContainEqual(
      expect.objectContaining({
        employeeInstanceId: employee.id,
        employeeName: name,
        accentColor: 'plum',
      }),
    );
  });

  it('withholds archive identities when the login is revoked during the historical read', async () => {
    const f = await setup();
    const employee = await f.custom('保留归档身份');
    await changeEmployeeInstanceLifecycle(f.a.context, employee.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: employee.revision,
      operation: 'archive',
    });
    const held = gate<number>();
    const release = gate();
    const database = fixture.db;
    const blocking = database.begin(async (tx) => {
      await tx`lock table allrice_employee_instances in access exclusive mode`;
      const [server] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      held.resolve(server!.pid);
      await release.promise;
    });
    void blocking.catch(held.reject);
    const pid = await held.promise;
    const reading = listHistoricalEmployeeInstances(
      f.a.context,
      f.a.workspaceId,
    );
    void reading.catch(() => {});
    try {
      await vi.waitFor(async () => {
        expect(
          await database`select 1 from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))`,
        ).not.toHaveLength(0);
      });
      await revokeSession(f.a.login.token);
    } finally {
      release.resolve();
      await blocking;
    }
    await expect(reading).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  });

  it('archives only the selected instance and restores a source profile into a new immutable revision', async () => {
    const f = await setup(),
      i = await f.custom('Original'),
      other = await f.custom('Other');
    const original =
      await fixture.db`select * from allrice_employee_instance_revisions where instance_id=${i.id}`;
    await updateEmployeeInstance(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      profile: { name: 'Changed' },
    });
    const s = await f.session(i.id),
      sent = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
        text: 'Synthetic pending task',
        clientMessageId: randomUUID(),
      });
    const frozen =
      await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
    const archive = {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 2,
      operation: 'archive',
    };
    const archived = await changeEmployeeInstanceLifecycle(
      f.a.context,
      i.id,
      archive,
    );
    expect(archived).toMatchObject({
      revision: 3,
      profile: { name: 'Changed' },
      archivedAt: expect.any(String),
    });
    expect(
      await changeEmployeeInstanceLifecycle(f.a.context, i.id, archive),
    ).toEqual(archived);
    await expect(getEmployeeInstance(f.a.context, i.id)).rejects.toMatchObject({
      code: 'instance_archived',
    });
    await expect(f.session(i.id)).rejects.toThrow();
    expect(
      (await listEmployeeInstances(f.a.context, f.a.workspaceId)).map(
        (x) => x.id,
      ),
    ).not.toContain(i.id);
    expect(
      (
        await listHistoricalEmployeeInstances(f.a.context, f.a.workspaceId)
      ).instances.map((x) => x.id),
    ).toContain(i.id);
    expect((await getEmployeeInstance(f.a.context, other.id)).id).toBe(
      other.id,
    );
    await expect(
      getEmployeeInstanceForHistory(f.b.context, i.id),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      changeEmployeeInstanceLifecycle(f.b.context, i.id, {
        ...archive,
        expectedRevision: 3,
        operation: 'restore',
        sourceRevision: 1,
      }),
    ).rejects.toThrow();
    const restored = await changeEmployeeInstanceLifecycle(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 3,
      operation: 'restore',
      sourceRevision: 1,
    });
    expect(restored).toMatchObject({
      id: i.id,
      revision: 4,
      profile: i.profile,
      archivedAt: null,
      creationSource: i.creationSource,
    });
    const history = await getEmployeeInstanceHistory(f.a.context, i.id);
    expect(
      history.revisions.map((r) => [
        r.revision,
        r.operation,
        r.restoredFromRevision,
      ]),
    ).toEqual([
      [4, 'restore', 1],
      [3, 'archive', null],
      [2, 'update', null],
      [1, 'create', null],
    ]);
    expect(
      (await getEmployeeInstanceHistory(f.a.context, i.id, 3)).revisions.map(
        (r) => r.revision,
      ),
    ).toEqual([2, 1]);
    await expect(
      changeEmployeeInstanceLifecycle(f.a.context, i.id, {
        ...archive,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    await expect(
      changeEmployeeInstanceLifecycle(f.a.context, i.id, {
        ...archive,
        expectedRevision: 4,
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    await expect(
      fixture.db`update allrice_employee_instance_revisions set profile='{}'::jsonb where instance_id=${i.id} and revision=1`,
    ).rejects.toThrow('employee_instance_revision_immutable');
    expect(
      await fixture.db`select * from allrice_employee_instance_revisions where instance_id=${i.id} and revision=1`,
    ).toEqual(original);
    expect(
      await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`,
    ).toEqual(frozen);
    expect(
      (
        await fixture.db`select cancel_requested_at from allrice_jobs where run_id=${sent.run.id}`
      )[0]!.cancel_requested_at,
    ).not.toBeNull();
    const next = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
      text: 'New task after restore',
      clientMessageId: randomUUID(),
      deliveryMode: 'follow_up',
    });
    expect(
      (
        await fixture.db`select cancel_requested_at from allrice_jobs where run_id=${next.run.id}`
      )[0]!.cancel_requested_at,
    ).toBeNull();
  });
  async function messageSideEffects(sessionId: string) {
    const [row] = await fixture.db`select
      (select count(*)::int from allrice_messages where session_id=${sessionId}) messages,
      (select count(*)::int from allrice_chat_input_requests where session_id=${sessionId}) receipts,
      (select count(*)::int from allrice_employee_runs where session_id=${sessionId}) runs,
      (select count(*)::int from allrice_audit_events where resource_id=${sessionId} and action='session.employee.version.refresh') version_audits,
      s.employee_version_id,s.updated_at
      from allrice_chat_sessions s where id=${sessionId}`;
    return row;
  }
  it.each(['general', 'custom'] as const)(
    'rejects writes to archived %s instances before messages, receipts or Session changes',
    async (kind) => {
      const f = await setup();
      const instanceId =
        kind === 'general'
          ? f.assignment.id
          : (await f.custom('Archived input')).id;
      const s = await f.session(instanceId);
      const input = {
        text: 'Preserve original input and verify every amount.',
        clientMessageId: randomUUID(),
      };
      const memory = await createPersonalEmployeeMemory(f.a.context, {
        workspaceId: f.a.workspaceId,
        instanceId,
        idempotencyKey: randomUUID(),
        summary: 'Preserve every amount',
        details: input.text,
      });
      const memoryState = () =>
        fixture.db`select recall_count,last_recalled_at from allrice_memories where id=${memory.id}`;
      const memoryBefore = await memoryState();
      const saved = await savePlatformEmployeeDraft(f.source.employeeId, {
        definition: {
          ...f.source.definition,
          description: 'Updated before archived input',
        },
        expectedRevisionId: f.source.revisionId,
      });
      await f.source.preview();
      expect(
        (
          await publishPlatformEmployee(f.source.employeeId, {
            scope: 'assigned',
            expectedRevisionId: saved!.currentDraft!.id,
          })
        ).valid,
      ).toBe(true);
      const updatedVersion = (
        await getEmployeeInstance(f.a.context, instanceId)
      ).source.employeeVersionId;
      expect(updatedVersion).not.toBe(s.employeeVersionId);
      // Publication eagerly refreshes existing Sessions. Exercise the supported
      // stale-Session path explicitly in this isolated fixture.
      await fixture.db`update allrice_chat_sessions set employee_version_id=${s.employeeVersionId} where id=${s.id}`;
      await changeEmployeeInstanceLifecycle(f.a.context, instanceId, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        operation: 'archive',
      });
      const before = await messageSideEffects(s.id);
      for (const deliveryMode of ['immediate', 'follow_up', 'steer'] as const) {
        await expect(
          sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
            ...input,
            clientMessageId:
              deliveryMode === 'immediate'
                ? input.clientMessageId
                : randomUUID(),
            ...(deliveryMode === 'immediate' ? {} : { deliveryMode }),
            ...(deliveryMode === 'steer'
              ? { expectedTurnId: randomUUID(), expectedGeneration: 1 }
              : {}),
          }),
        ).rejects.toMatchObject({ code: 'instance_archived' });
        expect(await messageSideEffects(s.id)).toEqual(before);
        expect(await memoryState()).toEqual(memoryBefore);
      }
      await changeEmployeeInstanceLifecycle(f.a.context, instanceId, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        operation: 'restore',
        sourceRevision: 1,
      });
      const sent = await sendChatMessage(
        f.a.context,
        f.a.workspaceId,
        s.id,
        input,
      );
      expect(
        (await sendChatMessage(f.a.context, f.a.workspaceId, s.id, input)).run
          .id,
      ).toBe(sent.run.id);
      expect(await messageSideEffects(s.id)).toMatchObject({
        messages: 2,
        receipts: 1,
        runs: 1,
        employee_version_id: updatedVersion,
        version_audits: 1,
      });
      // Ordinary chat freezes confirmed documents instead of performing the
      // retired recall write. Restoring the instance admits the exact memory,
      // while retrying the same input must not create new recall side effects.
      expect(await memoryState()).toEqual(memoryBefore);
      const [restoredRun] =
        await fixture.db`select prompt_snapshot,memory_context_state from allrice_employee_runs where run_id=${sent.run.id}`;
      const [pair] = await fixture.db<
        { summary: string; details: string | null }[]
      >`select summary,details from allrice_memories where id=${memory.id}`;
      expect(pair).toEqual({
        summary: 'Preserve every amount',
        details: input.text,
      });
      expect(restoredRun!.prompt_snapshot.memories).toEqual([]);
      expect(restoredRun!.prompt_snapshot.employeeDocuments.schemaVersion).toBe(
        2,
      );
      expect(restoredRun!.prompt_snapshot.employeeDocuments.memory).toContain(
        `[1] ${pair!.summary}（有说明）`,
      );
      expect(
        restoredRun!.prompt_snapshot.employeeDocuments.memory,
      ).not.toContain(input.text);
      expect(restoredRun!.memory_context_state.pins).toEqual([
        {
          number: 1,
          id: memory.id,
          revision: memory.revision,
          pairDigest: memoryPairDigest(pair!),
          hasDetails: true,
        },
      ]);
    },
  );
  it('waits for a concurrent archive before persisting a message from a stale Session read', async () => {
    const f = await setup(),
      i = await f.custom('Concurrent archive'),
      s = await f.session(i.id);
    const before = await messageSideEffects(s.id),
      locked = gate(),
      proceed = gate();
    let archiverPid = 0;
    const original = accessCancellation.cancelEmployeeAccessRuns;
    const spy = vi
      .spyOn(accessCancellation, 'cancelEmployeeAccessRuns')
      .mockImplementationOnce(async (...args) => {
        archiverPid = (await args[0]`select pg_backend_pid() pid`)[0]!.pid;
        locked.resolve();
        await proceed.promise;
        return original(...args);
      });
    const archival = changeEmployeeInstanceLifecycle(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      operation: 'archive',
    });
    void archival.catch(() => undefined);
    await locked.promise;
    const sending = sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
      text: 'Stale input',
      clientMessageId: randomUUID(),
    });
    void sending.catch(() => undefined);
    try {
      await vi.waitFor(
        async () => {
          const blocked =
            await fixture.db`select pid from pg_stat_activity where ${archiverPid} = any(pg_blocking_pids(pid))`;
          expect(blocked.length).toBeGreaterThan(0);
        },
        { timeout: 5000, interval: 10 },
      );
    } finally {
      proceed.resolve();
      spy.mockRestore();
    }
    await archival;
    await expect(sending).rejects.toMatchObject({ code: 'instance_archived' });
    expect(await messageSideEffects(s.id)).toEqual(before);
  });
  it('keeps withdrawn instances discoverable without reviving archived instances on reassignment', async () => {
    const f = await setup(),
      i = await f.custom('Historical');
    await changeEmployeeInstanceLifecycle(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      operation: 'archive',
    });
    await f.change('withdraw');
    expect((await getEmployeeInstanceForHistory(f.a.context, i.id)).id).toBe(
      i.id,
    );
    const withdrawn = await listHistoricalEmployeeInstances(
      f.a.context,
      f.a.workspaceId,
    );
    expect(withdrawn.instances.map((x) => x.id)).toContain(i.id);
    expect(withdrawn.restorableInstances).toEqual([]);
    await expect(
      changeEmployeeInstanceLifecycle(f.a.context, i.id, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        operation: 'restore',
        sourceRevision: 1,
      }),
    ).rejects.toThrow();
    await f.change('assign');
    expect(
      (await getEmployeeInstanceForHistory(f.a.context, i.id)).archivedAt,
    ).not.toBeNull();
    expect(
      (await listEmployeeInstances(f.a.context, f.a.workspaceId)).map(
        (x) => x.id,
      ),
    ).not.toContain(i.id);
    expect(
      (await listHistoricalEmployeeInstances(f.a.context, f.a.workspaceId))
        .restorableInstances,
    ).toContainEqual(expect.objectContaining({ id: i.id }));
  });

  it('denies sidebar order changes without a user session or writable membership', async () => {
    const f = await principal();
    const input = {
      workspaceId: f.workspaceId,
      expectedRevision: 0,
      employeeInstanceIds: [],
    };
    await expect(
      sidebarOrder.reorderEmployeeSidebar(
        { ...f.context, sessionId: '' },
        input,
      ),
    ).rejects.toMatchObject({ code: 'authentication_required' });
    await fixture.db`update allrice_memberships set role='viewer'
      where organization_id=${f.organizationId} and user_id=${f.user.id}`;
    e3HttpAuth.context = f.context;
    try {
      const routePath =
        '../../../../apps/web/app/api/v1/employee-instances/sidebar-order/route.ts';
      const { PATCH } = await import(routePath);
      const response = await PATCH(
        new Request(
          'https://allrice.test/api/v1/employee-instances/sidebar-order',
          {
            method: 'PATCH',
            headers: {
              origin: 'https://allrice.test',
              'content-type': 'application/json',
            },
            body: JSON.stringify(input),
          },
        ),
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(
        await fixture.db`select 1 from allrice_settings
        where scope_type='user' and scope_id=${f.user.id}
          and key like 'employee-sidebar-order-v1:%'`,
      ).toEqual([]);
    } finally {
      e3HttpAuth.context = null;
    }
  });

  it('keeps employee order authoritative across drag, creation, archive and restore', async () => {
    const f = await setup();
    const { workspaceId, organizationId, context, user } = f.a;
    const db = fixture.db;
    await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'employee-sidebar-order-test',
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId: user.id }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const create = (name: string) =>
      createEmployeeInstance(context, {
        workspaceId,
        expectedOwnerId: user.id,
        requestId: randomUUID(),
        profile: { name },
      });
    const reorder = (expectedRevision: number, employeeInstanceIds: string[]) =>
      sidebarOrder.reorderEmployeeSidebar(context, {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision,
        employeeInstanceIds,
      });
    const first = await create('First');
    const second = await create('Second');
    const third = await create('Third');
    const initial = (await reorder(0, [])).order;
    expect(initial.employeeInstanceIds.slice(0, 3)).toEqual([
      third.id,
      second.id,
      first.id,
    ]);
    await expect(
      sidebarOrder.reorderEmployeeSidebar(
        { ...context, organizationId: organizationId.toUpperCase() },
        {
          workspaceId: workspaceId.toUpperCase(),
          requestId: randomUUID(),
          expectedRevision: initial.revision,
          employeeInstanceIds: initial.employeeInstanceIds.map((id) =>
            id.toUpperCase(),
          ),
        },
      ),
    ).resolves.toEqual({ conflict: false, order: initial });
    const tail = initial.employeeInstanceIds.slice(3);
    const writes = await Promise.all([
      reorder(initial.revision, [first.id, second.id, third.id, ...tail]),
      reorder(initial.revision, [second.id, first.id, third.id, ...tail]),
    ]);
    expect(writes.filter(({ conflict }) => !conflict)).toHaveLength(1);
    expect(writes[0]!.order).toEqual(writes[1]!.order);
    const afterDrag = writes[0]!.order;
    expect((await getEmployeeInstance(context, first.id)).revision).toBe(
      first.revision,
    );

    const held = gate();
    const release = gate();
    const original = sidebarOrder.updateEmployeeSidebarMembership;
    let creatorPid = 0;
    const spy = vi
      .spyOn(sidebarOrder, 'updateEmployeeSidebarMembership')
      .mockImplementationOnce(async (...args) => {
        creatorPid = (await args[0]`select pg_backend_pid()::int pid`)[0]!.pid;
        held.resolve();
        await release.promise;
        return original(...args);
      });
    const creating = create('Concurrent');
    void creating.catch(held.reject);
    try {
      await held.promise;
      const dragging = reorder(
        afterDrag.revision,
        [...afterDrag.employeeInstanceIds].reverse(),
      );
      void dragging.catch(() => undefined);
      try {
        await vi.waitFor(
          async () => {
            const blocked =
              await db`select 1 from pg_stat_activity where ${creatorPid} = any(pg_blocking_pids(pid))`;
            expect(blocked).not.toHaveLength(0);
          },
          { interval: 10, timeout: 450 },
        );
      } finally {
        release.resolve();
      }
      const created = await creating;
      expect(await dragging).toMatchObject({
        conflict: true,
        order: {
          employeeInstanceIds: [created.id, ...afterDrag.employeeInstanceIds],
        },
      });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    const archived = await changeEmployeeInstanceLifecycle(context, first.id, {
      workspaceId,
      requestId: randomUUID(),
      expectedRevision: first.revision,
      operation: 'archive',
    });
    expect((await reorder(0, [])).order.employeeInstanceIds).not.toContain(
      first.id,
    );
    await changeEmployeeInstanceLifecycle(context, first.id, {
      workspaceId,
      requestId: randomUUID(),
      expectedRevision: archived.revision,
      operation: 'restore',
      sourceRevision: first.revision,
    });
    const restored = (await reorder(0, [])).order.employeeInstanceIds;
    expect(restored[0]).toBe(first.id);
    expect(restored).toHaveLength(initial.employeeInstanceIds.length + 1);
    expect(new Set(restored).size).toBe(restored.length);
  });

  async function employeeMarketFixture() {
    const owner = await principal();
    const { workspaceId, organizationId, context, user } = owner;
    const db = fixture.db;
    const cutover = createDEntryCutoverGateStore(db);
    if (!(await cutover.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);
    }
    await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'employee-market-test',
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId: user.id }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const create = (name: string) =>
      createEmployeeInstance(context, {
        workspaceId,
        expectedOwnerId: user.id,
        requestId: randomUUID(),
        profile: { name },
      });
    const hire = (
      templateId = 'market',
      requestId = randomUUID(),
      kind: 'team' | 'role' = 'team',
      restoreSkillIds: string[] = [],
    ) =>
      hireFromEmployeeMarket(context, {
        workspaceId,
        requestId,
        kind,
        templateId,
        restoreSkillIds,
      });
    async function setCapacity(remaining: number) {
      const who = { organizationId, personId: user.id };
      const used = await db.begin(
        async (tx) =>
          (await readNativeWebEmployeeIdsBatch(tx, [who], true)).get(
            rosterOwnerKey(who),
          )!.size,
      );
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,verified_web_slot_capacity)
        values (${user.id},${randomUUID()},${organizationId},'stopped','warm',${used + remaining})
        on conflict (person_id) do update set verified_web_slot_capacity=excluded.verified_web_slot_capacity`;
    }
    const order = async () =>
      (
        await sidebarOrder.reorderEmployeeSidebar(context, {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          employeeInstanceIds: [],
        })
      ).order;
    const catalog = () => readEmployeeMarket(context, workspaceId);
    const setPack = () => db`insert into allrice_organization_industry_packs
      (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
      values(${organizationId},${MATERIALS_SCIENCE_PACK_ID},'1.0.0',${'sha256:' + 'a'.repeat(64)},${user.id},'isolated fixture')`;
    return {
      owner,
      db,
      context,
      workspaceId,
      create,
      hire,
      catalog,
      order,
      setCapacity,
      setPack,
    };
  }

  it('rechecks a verified VM before falling back to the sealed employee capacity', async () => {
    const f = await employeeMarketFixture();
    await f.setCapacity(1);
    const personId = f.owner.user.id;
    const input = {
      workspaceId: f.workspaceId,
      expectedOwnerId: personId,
      requestId: randomUUID(),
      profile: { name: 'Capacity check' },
    };
    const create = () => createEmployeeInstance(f.context, input);
    const prepared = gate();
    const resume = gate();
    const original = nativeWebCapacity.prepareNativeWebSlots;
    const preparation = vi
      .spyOn(nativeWebCapacity, 'prepareNativeWebSlots')
      .mockImplementationOnce(async (context) => {
        const slots = await original(context);
        prepared.resolve();
        await resume.promise;
        return slots;
      });
    const configured = vi
      .spyOn(serviceBuildIdentity, 'readServicePersonVmEmployeePortSlots')
      .mockImplementation(async () => {
        // File preparation must be able to run while neither admission row
        // is locked by this request.
        await f.db.begin(async (tx) => {
          await tx`select id from allrice_users where id=${personId} for no key update nowait`;
          await tx`select person_id from person_virtual_machines where person_id=${personId} for update nowait`;
        });
        return 2;
      });
    const pending = create();
    void pending.catch(prepared.reject);
    try {
      await prepared.promise;
      await f.db`update person_virtual_machines set verified_web_slot_capacity=null where person_id=${personId}`;
      resume.resolve();
      await expect(pending).rejects.toBeInstanceOf(
        accessCancellation.EmployeeAccessBusyError,
      );
      expect(configured).not.toHaveBeenCalled();
      expect(
        await f.db`select id from allrice_employee_instances
          where owner_id=${personId} and creation_request_id=${input.requestId}`,
      ).toEqual([]);
      const employee = await create();
      expect(configured).toHaveBeenCalledOnce();
      const archived = await changeEmployeeInstanceLifecycle(
        f.context,
        employee.id,
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          operation: 'archive',
          expectedRevision: employee.revision,
        },
      );
      const restoreInput = {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        operation: 'restore',
        expectedRevision: archived.revision,
        sourceRevision: employee.revision,
      };
      const restore = () =>
        changeEmployeeInstanceLifecycle(f.context, employee.id, restoreInput);
      const restored = await restore();
      expect(configured).toHaveBeenCalledTimes(2);
      await f.db.begin(async (blocker) => {
        await blocker`lock table person_virtual_machines in access exclusive mode`;
        await expect(create()).resolves.toEqual(employee);
        await expect(restore()).resolves.toEqual(restored);
      });
      expect(configured).toHaveBeenCalledTimes(2);
    } finally {
      resume.resolve();
      await pending.catch(() => undefined);
      preparation.mockRestore();
      configured.mockRestore();
    }
  });

  it('employee market hires against verified capacity when the host seal is unavailable', async () => {
    const f = await employeeMarketFixture();
    await f.setCapacity(2);
    const seal = vi
      .spyOn(serviceBuildIdentity, 'readServicePersonVmEmployeePortSlots')
      .mockRejectedValue(new Error('Host seal unavailable'));
    try {
      await expect(f.hire()).resolves.toMatchObject({ status: 'hired' });
      await expect(f.hire()).rejects.toMatchObject({
        code: 'employee_port_slots_full',
      });
      expect(seal).not.toHaveBeenCalled();
    } finally {
      seal.mockRestore();
    }
  });

  it('returns a retryable response when the create employee route cannot take the owner lock', async () => {
    const f = await employeeMarketFixture();
    await f.setCapacity(1);
    const requestId = randomUUID();
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/route.ts';
    const { POST } = await import(routePath);
    const create = () =>
      POST(
        new Request('https://allrice.test/api/v1/employee-instances', {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: f.workspaceId,
            expectedOwnerId: f.owner.user.id,
            requestId,
            profile: { name: 'Lock retry' },
          }),
        }),
      );
    e3HttpAuth.context = f.context;
    try {
      await f.db.begin(async (tx) => {
        await tx`select id from allrice_users where id=${f.owner.user.id} for no key update`;
        const reply = await create();
        expect(reply.status).toBe(503);
        expect(reply.headers.get('cache-control')).toBe('private, no-store');
        expect(await reply.json()).toMatchObject({
          error: {
            code: 'DEPENDENCY_UNAVAILABLE',
            retryable: true,
            message: '任务正在更新执行状态，本次修改未生效。请稍后重试。',
          },
        });
        expect(
          await tx`select id from allrice_employee_instances where creation_request_id=${requestId}`,
        ).toEqual([]);
      });
      const created = await create();
      expect(created.status).toBe(201);
      expect(created.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      e3HttpAuth.context = null;
    }
  }, 15_000);

  it('recognizes market recruitment provenance for disk preparation', async () => {
    const f = await employeeMarketFixture();
    const receipt = await f.hire();
    if (receipt.status !== 'hired') throw Error('Missing recruitment receipt');
    const personId = f.owner.user.id;
    const target = () =>
      readPersonVmDiskPreparationTarget(personId, new AbortController().signal);
    const prepared = await target();
    expect(prepared).toMatchObject({
      personId,
      workspaceId: f.workspaceId,
      policyRevision: 'employee-market-test',
    });
    expect(receipt.employees.map(({ id }) => id)).toContain(
      prepared && prepared !== 'version-source-unverified'
        ? prepared.employeeInstanceId
        : undefined,
    );
    await f.db`update allrice_audit_events set reason='unrecognized'
      where actor_id=${personId} and resource_id=${receipt.employees[0]!.id}
        and reason='employee_market_hire'`;
    await expect(target()).resolves.toBe('version-source-unverified');
  });

  it('employee market hires at 2 seats, rejects 0 and 1, and replays a whole team', async () => {
    const f = await employeeMarketFixture();
    const starter = await f.create('Existing');
    const before = await rosterCounts();
    const hidden = await f.catalog();
    expect(hidden.teams).toHaveLength(4);
    expect(hidden.teams.flatMap(({ roles }) => roles)).toHaveLength(8);
    // The public route enforces qualification on direct writes.
    e3HttpAuth.context = f.context;
    try {
      const routePath =
        '../../../../apps/web/app/api/v1/employee-market/route.ts';
      const { POST } = await import(routePath);
      const denied = await POST(
        new Request('https://allrice.test/api/v1/employee-market', {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: f.workspaceId,
            requestId: randomUUID(),
            kind: 'team',
            templateId: 'science',
            restoreSkillIds: [],
          }),
        }),
      );
      expect(denied.status).toBe(403);
      expect(denied.headers.get('x-allrice-employee-market-result')).toBe(
        'not-committed',
      );
    } finally {
      e3HttpAuth.context = null;
    }
    for (const seats of [0, 1]) {
      await f.setCapacity(seats);
      await expect(f.hire()).rejects.toMatchObject({
        code: 'employee_port_slots_full',
      });
      expect(await rosterCounts()).toEqual(before);
    }
    await f.setCapacity(2);
    const key = randomUUID();
    const [hired, replay] = await Promise.all([
      f.hire('market', key),
      f.hire('market', key),
    ]);
    expect(hired).toEqual(replay);
    expect(hired.status).toBe('hired');
    if (hired.status !== 'hired') throw Error('missing recruitment receipt');
    expect(hired.employees).toHaveLength(2);
    expect((await f.order()).employeeInstanceIds.slice(0, 3)).toEqual([
      ...hired.employees.map(({ id }) => id),
      starter.id,
    ]);
    await expect(f.hire('product', key)).rejects.toMatchObject({
      code: 'instance_conflict',
    });
    await f.setCapacity(2);
    const another = await f.hire();
    expect(another).toMatchObject({
      status: 'hired',
      employees: [{ name: '自媒体内容官 2' }, { name: '品牌策划师 2' }],
    });
    const fullCount = async () =>
      (await f.catalog()).teams.find(({ id }) => id === 'market')!.hired;
    expect(await fullCount()).toBe(2);
    const target = hired.employees[0]!;
    const archived = await changeEmployeeInstanceLifecycle(
      f.context,
      target.id,
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        operation: 'archive',
      },
    );
    expect(await fullCount()).toBe(1);
    expect(await f.hire('market', key)).toEqual(hired);
    await changeEmployeeInstanceLifecycle(f.context, target.id, {
      workspaceId: f.workspaceId,
      requestId: randomUUID(),
      expectedRevision: archived.revision,
      operation: 'restore',
      sourceRevision: 1,
    });
    expect(await fullCount()).toBe(2);
    expect((await f.order()).employeeInstanceIds[0]).toBe(target.id);
  });

  it('employee market blocks new research hires after installation capability removal and replays past receipts', async () => {
    const f = await employeeMarketFixture();
    await f.setCapacity(4);
    await f.setPack();
    const originalProfile = process.env.ALLRICE_DEPLOYMENT_PROFILE;
    const originalCapabilities = process.env.ALLRICE_INSTALLATION_CAPABILITIES;
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'materialsScience');
    try {
      expect((await f.catalog()).teams.map(({ id }) => id)).toContain(
        'science',
      );
      const committedId = randomUUID();
      const committed = await f.hire('sci-review', committedId, 'role');
      expect(committed.status).toBe('hired');
      const before = await rosterCounts();

      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', '');
      expect((await f.catalog()).teams.map(({ id }) => id)).not.toContain(
        'science',
      );
      for (const [kind, templateId] of [
        ['team', 'science'],
        ['role', 'sci-calc'],
      ] as const) {
        const requestId = randomUUID();
        await expect(f.hire(templateId, requestId, kind)).rejects.toMatchObject(
          {
            name: 'EmployeeMarketPackUnavailableError',
            code: 'authorization_denied',
          },
        );
        await expect(
          readEmployeeMarketReceipt(f.context, f.workspaceId, requestId),
        ).rejects.toMatchObject({ code: 'not_found' });
      }
      expect(await f.hire('sci-review', committedId, 'role')).toEqual(
        committed,
      );
      await expect(
        readEmployeeMarketReceipt(f.context, f.workspaceId, committedId),
      ).resolves.toEqual(committed);
      expect(await rosterCounts()).toEqual(before);
    } finally {
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', originalProfile);
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', originalCapabilities);
    }
  });

  it('employee market serializes hiring with the last seat, an old drag, and a restore', async () => {
    const f = await employeeMarketFixture();
    const first = await f.create('First staff');
    const second = await f.create('Second staff');
    const archived = await changeEmployeeInstanceLifecycle(
      f.context,
      second.id,
      {
        operation: 'archive',
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    );
    const before = await f.order();
    await f.setCapacity(3);
    const held = gate<number>();
    const release = gate();
    const createBatch = instances.createPersonalEmployeeBatch;
    const spy = vi
      .spyOn(instances, 'createPersonalEmployeeBatch')
      .mockImplementationOnce(async (...args) => {
        const [pid] = await args[0]`select pg_backend_pid() pid`;
        held.resolve(pid!.pid);
        await release.promise;
        return createBatch(...args);
      });
    const hired = f.hire('product');
    void hired.catch(held.reject);
    try {
      const pid = await held.promise;
      const dragging = sidebarOrder.reorderEmployeeSidebar(f.context, {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        expectedRevision: before.revision,
        employeeInstanceIds: before.employeeInstanceIds,
      });
      const restoring = changeEmployeeInstanceLifecycle(f.context, second.id, {
        operation: 'restore',
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        expectedRevision: archived.revision,
        sourceRevision: 1,
      });
      void dragging.catch(() => undefined);
      void restoring.catch(() => undefined);
      try {
        await vi.waitFor(
          async () => {
            const blocked = await f.db`
                with recursive queue(pid) as (
                  select ${pid}::int
                  union
                  select active.pid from pg_stat_activity active
                  join queue on queue.pid=any(pg_blocking_pids(active.pid))
                )
                select active.pid from queue
                join pg_stat_activity active using (pid)
                where active.pid<>${pid}
                  and active.application_name=current_setting('application_name')
                  and active.backend_type='client backend'
                  and active.query like 'select id from allrice_users%for no key update'
              `;
            expect(blocked).toHaveLength(2);
          },
          { interval: 10, timeout: 450 },
        );
      } finally {
        release.resolve();
      }
      const result = await hired;
      if (result.status !== 'hired') throw Error('missing recruitment receipt');
      expect(await dragging).toMatchObject({ conflict: true });
      await expect(restoring).resolves.toMatchObject({ archivedAt: null });
      const after = await f.order();
      expect(after.employeeInstanceIds).toEqual([
        second.id,
        ...result.employees.map(({ id }) => id),
        first.id,
      ]);
      await expect(f.create('Out of seats')).rejects.toMatchObject({
        code: 'employee_port_slots_full',
      });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });

  it('employee market rolls back every source, skill and order write if the second receipt fails', async () => {
    const f = await employeeMarketFixture();
    const starter = await f.create('Before failing hire');
    const original = await rosterCounts();
    const order = await f.order();
    const requestId = randomUUID();
    await f.db
      .unsafe(`create function fail_market_receipt() returns trigger language plpgsql as $$
      begin if new.position=2 then raise exception 'fixture second hire receipt'; end if; return new; end $$;
      create trigger fail_market_receipt before insert on allrice_employee_market_hires
        for each row execute function fail_market_receipt()`);
    try {
      await expect(f.hire('market', requestId)).rejects.toThrow(
        'fixture second hire receipt',
      );
      expect(await rosterCounts()).toEqual(original);
      expect(await f.order()).toEqual(order);
      expect(await readSelections(f.db, f.context)).toEqual({});
      expect((await f.catalog()).teams.every(({ hired }) => hired === 0)).toBe(
        true,
      );
      expect((await getEmployeeInstance(f.context, starter.id)).revision).toBe(
        1,
      );
    } finally {
      await f.db.unsafe(
        'drop trigger fail_market_receipt on allrice_employee_market_hires; drop function fail_market_receipt()',
      );
    }
    await expect(f.hire('market', requestId)).resolves.toMatchObject({
      status: 'hired',
    });
  });

  it('employee market rechecks an industry pack after a concurrent close and retains prior hires', async () => {
    const f = await employeeMarketFixture();
    await f.setPack();
    expect((await f.catalog()).teams).toHaveLength(5);
    const existing = await f.hire('science');
    expect(existing).toMatchObject({ status: 'hired' });
    const held = gate<number>();
    const release = gate();
    const closing = f.db.begin(async (tx) => {
      await tx`select id from allrice_organizations where id=${f.owner.organizationId} for no key update`;
      await tx`update allrice_organization_industry_packs set enabled=false,revision=revision+1
        where organization_id=${f.owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
      held.resolve((await tx`select pg_backend_pid() pid`)[0]!.pid);
      await release.promise;
    });
    void closing.catch(held.reject);
    await held.promise;
    const hiring = f.hire('science');
    void hiring.catch(() => undefined);
    try {
      await vi.waitFor(
        async () => {
          const blockers =
            await f.db`select 1 from pg_stat_activity where ${await held.promise} = any(pg_blocking_pids(pid))`;
          expect(blockers).not.toHaveLength(0);
        },
        { interval: 10, timeout: 450 },
      );
    } finally {
      release.resolve();
      await closing;
    }
    await expect(hiring).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect((await f.catalog()).teams).toHaveLength(4);
    if (existing.status !== 'hired') throw Error('missing recruitment receipt');
    await expect(
      readEmployeeMarketReceipt(f.context, f.workspaceId, existing.requestId),
    ).resolves.toEqual(existing);
    await expect(
      readEmployeeMarketReceipt(f.context, f.workspaceId, randomUUID()),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await f.order()).employeeInstanceIds).toEqual(
      existing.employees.map(({ id }) => id),
    );
    await revokeSession(f.owner.login.token);
    await expect(
      readEmployeeMarketReceipt(f.context, f.workspaceId, existing.requestId),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });

  it.each(['industry pack', 'login', 'receipt login'] as const)(
    'employee market rechecks %s before delivering a read',
    async (removed) => {
      const f = await employeeMarketFixture();
      await f.setPack();
      const receiptId = removed === 'receipt login' ? randomUUID() : undefined;
      if (receiptId)
        await expect(f.hire('market', receiptId)).resolves.toMatchObject({
          status: 'hired',
        });
      const blocked = gate<number>();
      const release = gate();
      let directoryChanged = false;
      const observer = new AbortController();
      const stop =
        removed === 'industry pack'
          ? await subscribeDEntryEmployeeArchive(
              {
                organizationId: f.owner.organizationId,
                personId: f.owner.user.id,
              },
              async () => {},
              observer.signal,
              () => {
                directoryChanged = true;
              },
            )
          : undefined;
      const holding = f.db.begin(async (tx) => {
        await tx`lock table allrice_employee_market_hires in access exclusive mode`;
        blocked.resolve((await tx`select pg_backend_pid() pid`)[0]!.pid);
        await release.promise;
      });
      void holding.catch(blocked.reject);
      const pid = await blocked.promise;
      const pending = receiptId
        ? readEmployeeMarketReceipt(f.context, f.workspaceId, receiptId)
        : f.catalog();
      void pending.catch(() => {});
      try {
        await vi.waitFor(
          async () => {
            expect(
              await f.db`select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`,
            ).not.toHaveLength(0);
          },
          { interval: 10, timeout: 1_000 },
        );
        if (removed !== 'industry pack') {
          await revokeSession(f.owner.login.token);
          release.resolve();
          await expect(pending).rejects.toMatchObject({
            code: 'authorization_denied',
          });
        } else {
          await f.db.begin(async (tx) => {
            await tx`select id from allrice_organizations where id=${f.owner.organizationId} for no key update`;
            await tx`update allrice_organization_industry_packs set enabled=false,revision=revision+1
              where organization_id=${f.owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
          });
          await vi.waitFor(() => expect(directoryChanged).toBe(true), {
            interval: 10,
            timeout: 1_000,
          });
          release.resolve();
          const result = await pending;
          if (!('teams' in result)) throw Error('Missing market directory');
          expect(result.materialsScienceEnabled).toBe(false);
          expect(result.teams).toHaveLength(4);
          expect(result.teams.flatMap(({ roles }) => roles)).toHaveLength(8);
          expect(
            result.teams.some(
              ({ requiresMaterialsScience }) => requiresMaterialsScience,
            ),
          ).toBe(false);
        }
      } finally {
        release.resolve();
        observer.abort();
        await holding;
        await pending.catch(() => {});
        await stop?.();
      }
    },
  );

  it.each([
    'industry pack',
    'login',
    'receipt login',
    'confirmation login',
  ] as const)(
    'employee market rechecks %s after the delivery transaction already read the cutover',
    async (removed) => {
      const f = await employeeMarketFixture();
      await f.setPack();
      const receiptId = removed === 'receipt login' ? randomUUID() : undefined;
      if (receiptId)
        await expect(f.hire('market', receiptId)).resolves.toMatchObject({
          status: 'hired',
        });
      const confirmationId =
        removed === 'confirmation login' ? randomUUID() : undefined;
      if (confirmationId) {
        await f.create('Existing staff');
        const source = readSealedOfficialSkillSources(
          vocationalManagedTools,
        ).skills.find(({ name }) => name === 'wechat-research')!;
        await manageOfficialVocationalSkill(
          f.context,
          {
            source: 'official',
            installationId: source.id,
            workspaceId: f.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 0,
            operation: 'uninstall',
          },
          async () => {},
          vocationalManagedTools,
        );
      }
      const reachedDelivery = gate();
      const resume = gate();
      const begin = f.db.begin.bind(f.db);
      const intercept = vi
        .spyOn(f.db, 'begin')
        .mockImplementation((...args) => {
          const [mode, read] = args;
          if (mode !== 'isolation level read committed read only')
            return begin(...args);
          return begin(mode, async (tx) => {
            // Reproduce a delivery transaction that took its first snapshot
            // before the related authorization change committed.
            expect(await readDEntryCutoverState(tx)).toBe('new-open');
            reachedDelivery.resolve();
            await resume.promise;
            return read(tx);
          });
        });
      const pending = receiptId
        ? readEmployeeMarketReceipt(f.context, f.workspaceId, receiptId)
        : confirmationId
          ? f.hire('market', confirmationId)
          : f.catalog();
      void pending.then(
        () =>
          reachedDelivery.reject(Error('Market delivery was not intercepted')),
        reachedDelivery.reject,
      );
      try {
        await reachedDelivery.promise;
        if (removed === 'industry pack') {
          await f.db`update allrice_organization_industry_packs set enabled=false,revision=revision+1
            where organization_id=${f.owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
          resume.resolve();
          const result = await pending;
          if (!('teams' in result)) throw Error('Missing market directory');
          expect(result.materialsScienceEnabled).toBe(false);
          expect(result.teams).toHaveLength(4);
          expect(
            result.teams.some(
              ({ requiresMaterialsScience }) => requiresMaterialsScience,
            ),
          ).toBe(false);
        } else {
          await revokeSession(f.owner.login.token);
          resume.resolve();
          await expect(pending).rejects.toMatchObject({
            code: 'authorization_denied',
          });
        }
      } finally {
        resume.resolve();
        await pending.catch(() => {});
        intercept.mockRestore();
      }
    },
  );

  it('employee market bounds catalog and receipt reads while the ledger table is locked', async () => {
    const f = await employeeMarketFixture();
    const requestId = randomUUID();
    await expect(f.hire('market', requestId)).resolves.toMatchObject({
      status: 'hired',
    });
    const held = gate();
    const release = gate();
    const locking = f.db.begin(async (tx) => {
      await tx`lock table allrice_employee_market_hires in access exclusive mode`;
      held.resolve();
      await release.promise;
    });
    void locking.catch(held.reject);
    try {
      await held.promise;
      await Promise.all([
        expect(
          readEmployeeMarket(f.context, f.workspaceId),
        ).rejects.toMatchObject({ code: '55P03' }),
        expect(
          readEmployeeMarketReceipt(f.context, f.workspaceId, requestId),
        ).rejects.toMatchObject({ code: '55P03' }),
      ]);
    } finally {
      release.resolve();
      await locking;
    }
  });

  it('employee market archive checks the source as well as the profile revision', async () => {
    const f = await employeeMarketFixture();
    const employee = await f.create('Archive target');
    const { profile } = await getEmployeeDetails(f.context, employee.id);
    const request = {
      operation: 'archive',
      workspaceId: f.workspaceId,
      expectedRevision: profile.revision,
      requestId: randomUUID(),
    };
    await expect(
      changeEmployeeInstanceLifecycle(f.context, employee.id, request, {
        requireArchiveSource: true,
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    await expect(
      changeEmployeeInstanceLifecycle(f.context, employee.id, {
        ...request,
        expectedSource: { ...profile.source, employeeVersionId: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    expect((await f.order()).employeeInstanceIds).toEqual([employee.id]);
    await expect(
      changeEmployeeInstanceLifecycle(
        f.context,
        employee.id,
        {
          ...request,
          expectedSource: profile.source,
        },
        { requireArchiveSource: true },
      ),
    ).resolves.toMatchObject({
      source: profile.source,
      archivedAt: expect.any(String),
      revision: profile.revision + 1,
    });
  });

  it('employee market confirms an uninstalled skill and enables it only for its recruit', async () => {
    const f = await employeeMarketFixture();
    const starter = await f.create('Existing staff');
    const source = readSealedOfficialSkillSources(
      vocationalManagedTools,
    ).skills.find(({ name }) => name === 'wechat-research')!;
    expect(
      active(
        source,
        current(source, await readSelections(f.db, f.context)),
        starter.id,
      ),
    ).toBe(true);
    const held = gate<number>();
    const release = gate();
    const uninstall = manageOfficialVocationalSkill(
      f.context,
      {
        source: 'official',
        installationId: source.id,
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        operation: 'uninstall',
      },
      async () => {},
      vocationalManagedTools,
      async (tx) => {
        held.resolve((await tx`select pg_backend_pid() pid`)[0]!.pid);
        await release.promise;
      },
    );
    void uninstall.catch(held.reject);
    await held.promise;
    const requestId = randomUUID();
    const competing = f.hire('market', requestId);
    void competing.catch(() => undefined);
    try {
      await vi.waitFor(
        async () => {
          const blockers =
            await f.db`select 1 from pg_stat_activity where ${await held.promise} = any(pg_blocking_pids(pid))`;
          expect(blockers).not.toHaveLength(0);
        },
        { interval: 10, timeout: 450 },
      );
    } finally {
      release.resolve();
      await uninstall;
    }
    expect(await competing).toMatchObject({
      status: 'confirm_skills',
      skills: [{ id: source.id }],
    });
    expect((await f.order()).employeeInstanceIds).toEqual([starter.id]);
    const feed = createDEntryAuthorityFeed(
      process.env.ALLRICE_TEST_DATABASE_URL!,
    );
    const listener = new AbortController();
    const skillChanges: DEntryAuthorityChange[] = [];
    try {
      await feed.subscribe(
        {
          changed(change) {
            if (
              change.table === dEntryOfficialSkillChange &&
              change.organizationId === f.owner.organizationId &&
              change.personId === f.owner.user.id
            )
              skillChanges.push(change);
          },
          lost: (error) => listener.abort(error),
        },
        listener.signal,
      );
      const result = await f.hire('market', requestId, 'team', [source.id]);
      if (result.status !== 'hired') throw Error('missing recruitment receipt');
      await feed.observeThroughCommit(listener.signal);
      expect(skillChanges).toEqual([
        expect.objectContaining({
          id: null,
          workspaceId: null,
          officialSkillGrantOnly: true,
        }),
      ]);
      const selection = current(source, await readSelections(f.db, f.context));
      expect(active(source, selection, result.employees[0]!.id)).toBe(true);
      expect(active(source, selection, result.employees[1]!.id)).toBe(false);
      expect(active(source, selection, starter.id)).toBe(false);
    } finally {
      await feed.close();
    }
  });

  it('delivers official skill grant hints to skills and withdrawal hints to browser viewers', async () => {
    const f = await employeeMarketFixture();
    const employee = await f.create('Existing browser user');
    const source = readSealedOfficialSkillSources(
      vocationalManagedTools,
    ).skills.find(({ name }) => name === 'wechat-research')!;
    const identity = {
      organizationId: f.owner.organizationId,
      workspaceId: f.workspaceId,
      personId: f.owner.user.id,
      employeeInstanceId: employee.id,
      threadId: randomUUID(),
    };
    const lifetime = new AbortController();
    const lost = (error: unknown) => lifetime.abort(error);
    const skillHints = vi.fn();
    const viewerHints = vi.fn();
    const skills = await subscribeDEntrySkillChanges(
      identity,
      f.context.sessionId,
      lifetime.signal,
      skillHints,
      lost,
    );
    try {
      const viewer = await subscribeDEntryScopedChanges(
        identity,
        f.context.sessionId,
        lifetime.signal,
        (change) => {
          if (change?.table === dEntryOfficialSkillChange) viewerHints(change);
        },
        lost,
        identity.threadId,
        true,
        false,
        lifetime.signal,
        undefined,
        {
          browserId: randomUUID(),
          grantId: randomUUID(),
          targetId: randomUUID(),
          ignoreOfficialSkillGrants: true,
        },
      );
      try {
        const operations = [
          'uninstall',
          'install',
          'enable',
          'disable',
          'uninstall',
        ] as const;
        for (const [revision, operation] of operations.entries()) {
          await manageOfficialVocationalSkill(
            f.context,
            {
              source: 'official',
              installationId: source.id,
              workspaceId: f.workspaceId,
              expectedRevision: revision,
              requestId: randomUUID(),
              operation,
              ...(operation === 'enable' || operation === 'disable'
                ? { instanceId: employee.id }
                : {}),
            },
            async () => {},
            vocationalManagedTools,
          );
          await viewer.throughCommit(lifetime.signal);
        }
        const skillChanges = skillHints.mock.calls
          .map(([change]) => change)
          .filter((change) => change?.table === dEntryOfficialSkillChange);
        expect(
          skillChanges.map(
            ({ officialSkillGrantOnly }) => officialSkillGrantOnly,
          ),
        ).toEqual([false, true, true, false, false]);
        expect(
          viewerHints.mock.calls.map(([change]) => [
            change.id,
            change.officialSkillGrantOnly,
          ]),
        ).toEqual([
          [null, false],
          [employee.id, false],
          [null, false],
        ]);
      } finally {
        viewer.close();
      }
    } finally {
      skills.close();
    }
  });

  it('employee market releases identity locks when attachment admission holds the skill lock', async () => {
    const f = await employeeMarketFixture();
    const held = gate<number>();
    const release = gate();
    const attachment = f.db.begin(async (tx) => {
      await lockDEntryVocationalInputSkills(tx, f.owner.organizationId);
      held.resolve((await tx`select pg_backend_pid() pid`)[0]!.pid);
      await release.promise;
      await tx`select id from allrice_users where id=${f.owner.user.id} for share`;
    });
    void attachment.catch(held.reject);
    const blocker = await held.promise;
    const requestId = randomUUID();
    const hiring = f.hire('market', requestId);
    const waitedForContent = vi
      .waitFor(
        async () => {
          const rows =
            await f.db`select 1 from pg_stat_activity where ${blocker} = any(pg_blocking_pids(pid))`;
          expect(rows).not.toHaveLength(0);
        },
        { interval: 10, timeout: 1_000 },
      )
      .then(
        () => true,
        () => false,
      );
    try {
      await expect(hiring).rejects.toMatchObject({
        name: 'EmployeeMarketReceiptPendingError',
        requestId,
        cause: expect.any(accessCancellation.EmployeeAccessBusyError),
      });
      expect(await waitedForContent).toBe(false);
      expect((await f.order()).employeeInstanceIds).toEqual([]);
    } finally {
      release.resolve();
      await attachment;
      await waitedForContent;
    }
    await expect(f.hire('market', requestId)).resolves.toMatchObject({
      status: 'hired',
      requestId,
    });
  });

  it(
    'employee market rolls back a hire if the login expires before commit',
    { timeout: 15_000 },
    async () => {
      const f = await employeeMarketFixture();
      const before = await rosterCounts();
      const [session] = await f.db<{ expires_at: Date }[]>`
      update allrice_sessions set expires_at=clock_timestamp()+interval '3 seconds'
      where id=${f.context.sessionId!} returning expires_at`;
      const reachedCommit = gate();
      const release = gate();
      const prepare = cloudGrants.prepareTenantCloudGrants;
      const intercept = vi
        .spyOn(cloudGrants, 'prepareTenantCloudGrants')
        .mockImplementationOnce(async (...args) => {
          await prepare(...args);
          reachedCommit.resolve();
          await release.promise;
        });
      const requestId = randomUUID();
      const hiring = f.hire('market', requestId);
      void hiring.catch(reachedCommit.reject);
      try {
        await reachedCommit.promise;
        await f.db`select pg_sleep(greatest(0,
        extract(epoch from (${session!.expires_at}::timestamptz - clock_timestamp())
      ))::double precision)`;
        release.resolve();
        await expect(hiring).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(await rosterCounts()).toEqual(before);
        expect(
          await f.db`select 1 from allrice_employee_market_hires
        where owner_id=${f.owner.user.id} and request_id=${requestId}`,
        ).toEqual([]);
        expect(
          await f.db`select key from allrice_settings
        where scope_type='user' and scope_id=${f.owner.user.id}
          and (key like 'employee-sidebar-order-v1:%' or key like 'vocational-skill-v1:%')`,
        ).toEqual([]);
      } finally {
        release.resolve();
        await hiring.catch(() => {});
        intercept.mockRestore();
      }
    },
  );

  it('employee market withholds a committed receipt when the login is revoked before delivery', async () => {
    const f = await employeeMarketFixture();
    const preparing = gate();
    const release = gate();
    const ready = vi
      .spyOn(tenantAccess, 'ensureWorkspaceManagedBrowserReady')
      .mockImplementationOnce(async () => {
        preparing.resolve();
        await release.promise;
      });
    const requestId = randomUUID();
    const hiring = f.hire('market', requestId);
    void hiring.catch(preparing.reject);
    try {
      await preparing.promise;
      const committed = await f.db<{ employee_instance_id: string }[]>`
        select employee_instance_id from allrice_employee_market_hires
        where owner_id=${f.owner.user.id} and request_id=${requestId}
        order by position
      `;
      expect(committed).toHaveLength(2);
      await revokeSession(f.owner.login.token);
      release.resolve();
      await expect(hiring).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const context = (await authenticateSession(
        (await createSession(f.owner.user.id)).token,
        { organizationId: f.owner.organizationId, workspaceId: f.workspaceId },
      ))!;
      const replay = await hireFromEmployeeMarket(context, {
        workspaceId: f.workspaceId,
        requestId,
        kind: 'team',
        templateId: 'market',
        restoreSkillIds: [],
      });
      expect(replay).toMatchObject({
        status: 'hired',
        requestId,
        employees: committed.map(({ employee_instance_id }) => ({
          id: employee_instance_id,
        })),
      });
      expect(
        await f.db`select id from allrice_employee_instances where owner_id=${f.owner.user.id}`,
      ).toHaveLength(2);
    } finally {
      release.resolve();
      await hiring.catch(() => undefined);
      ready.mockRestore();
    }
  });

  it('preserves the original hire when delivery and replay locks are busy', async () => {
    const f = await employeeMarketFixture();
    const preparing = gate();
    const deliver = gate();
    const ready = vi
      .spyOn(tenantAccess, 'ensureWorkspaceManagedBrowserReady')
      .mockImplementationOnce(async () => {
        preparing.resolve();
        await deliver.promise;
      });
    const requestId = randomUUID();
    const hiring = f.hire('market', requestId);
    void hiring.catch(preparing.reject);
    const held = gate();
    const unlock = gate();
    let competing: Promise<unknown> | undefined;
    try {
      await preparing.promise;
      competing = f.db.begin(async (tx) => {
        await tx`select id from allrice_users where id=${f.owner.user.id} for no key update`;
        held.resolve();
        await unlock.promise;
      });
      void competing.catch(held.reject);
      await held.promise;
      deliver.resolve();
      await expect(hiring).rejects.toBeInstanceOf(
        EmployeeMarketReceiptPendingError,
      );
      await expect(hiring).rejects.toMatchObject({ requestId });
      // Keep the lock held through a real HTTP replay. This request cannot
      // read the original receipt because it is waiting on authority first.
      e3HttpAuth.context = f.context;
      const routePath =
        '../../../../apps/web/app/api/v1/employee-market/route.ts';
      const { POST } = await import(routePath);
      const retry = await POST(
        new Request('https://allrice.test/api/v1/employee-market', {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: f.workspaceId,
            requestId,
            kind: 'team',
            templateId: 'market',
            restoreSkillIds: [],
          }),
        }),
      );
      expect(retry.status).toBe(503);
      expect(await retry.json()).toMatchObject({
        error: {
          code: 'DEPENDENCY_UNAVAILABLE',
          requestId,
          message: '招聘结果待核对，请继续上次招聘。',
        },
      });
    } finally {
      e3HttpAuth.context = null;
      deliver.resolve();
      unlock.resolve();
      await competing;
      await hiring.catch(() => undefined);
      ready.mockRestore();
    }
    const config = vi
      .spyOn(serviceBuildIdentity, 'readServicePersonVmEmployeePortSlots')
      .mockRejectedValueOnce(new Error('seat configuration unavailable'));
    try {
      const committed = await f.db<{ employee_instance_id: string }[]>`
        select employee_instance_id from allrice_employee_market_hires
        where owner_id=${f.owner.user.id} and request_id=${requestId} order by position
      `;
      expect(committed).toHaveLength(2);
      await expect(f.hire('market', requestId)).resolves.toMatchObject({
        status: 'hired',
        requestId,
        employees: committed.map(({ employee_instance_id }) => ({
          id: employee_instance_id,
        })),
      });
      expect(config).toHaveBeenCalledTimes(1);
    } finally {
      config.mockRestore();
    }
  }, 15_000);

  it('finds a restorable 4.1 employee past a full page of withdrawn history', async () => {
    const f = await setup();
    const { workspaceId, organizationId, context, user } = f.a;
    const db = fixture.db;
    const old = await f.custom('Withdrawn employee');
    await changeEmployeeInstanceLifecycle(context, old.id, {
      workspaceId,
      requestId: randomUUID(),
      expectedRevision: old.revision,
      operation: 'archive',
    });
    // The cutover disabled the assignment independently of deployment status.
    await db`update allrice_employee_assignments set active=false,is_default=false
      where id=${old.assignmentId}`;
    // The UUIDs sort above generated v4 IDs, so no eligible employee can
    // share the first page with this legacy history.
    await db`insert into allrice_employee_instances
      (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,
       creation_request_id,creation_input,profile,revision,archived_at)
      select ('ffffffff-ffff-8fff-bfff-' || lpad(n::text,12,'0'))::uuid,
        i.organization_id,i.workspace_id,i.owner_id,i.assignment_id,i.kind,
        i.creation_version_id,gen_random_uuid(),i.creation_input,i.profile,i.revision,i.archived_at
      from allrice_employee_instances i cross join generate_series(1,100) n
      where i.id=${old.id}`;
    const earlierId = 'ffffffff-ffff-8fff-bfff-000000000100';
    await db`insert into allrice_employee_instance_revisions
      (instance_id,revision,profile,operation,archived_at)
      select ${earlierId},revision,profile,operation,archived_at
      from allrice_employee_instance_revisions where instance_id=${old.id}`;
    await db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${db.json({
        revision: 'restorable-employee-history-test',
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId: user.id }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    e3HttpAuth.context = context;
    try {
      const create = (name: string) =>
        createEmployeeInstance(context, {
          workspaceId,
          expectedOwnerId: user.id,
          requestId: randomUUID(),
          profile: { name },
        });
      const live = await create('Active 4.1 employee');
      const target = await create('Archived 4.1 employee');
      const archived = await changeEmployeeInstanceLifecycle(
        context,
        target.id,
        {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: target.revision,
          operation: 'archive',
        },
      );
      const routePath =
        '../../../../apps/web/app/api/v1/employee-instances/route.ts';
      const { GET: listInstances } = await import(routePath);
      const read = async (beforeId?: string) => {
        const query = new URLSearchParams({ workspaceId, view: 'history' });
        if (beforeId) query.set('beforeId', beforeId);
        const response: Response = await listInstances(
          new Request(
            `https://allrice.test/api/v1/employee-instances?${query}`,
          ),
        );
        expect(response.status).toBe(200);
        return (await response.json()) as Awaited<
          ReturnType<typeof listHistoricalEmployeeInstances>
        >;
      };
      const first = await read();
      expect(first.instances).toHaveLength(100);
      expect(first.restorableInstances).toBeUndefined();
      expect(first.nextBeforeId).toBe('ffffffff-ffff-8fff-bfff-000000000001');
      const second = await read(first.nextBeforeId!);
      expect(second.nextBeforeId).toBeNull();
      expect(second.instances.map((instance) => instance.id)).toEqual(
        expect.arrayContaining([old.id, live.id, target.id]),
      );
      expect(second.restorableInstances).toEqual([archived]);
      // Eligibility is current for the whole scope, even for a record whose
      // history row was read before an administrator revoked its assignment.
      await db`update allrice_employee_assignments set active=true
        where id=${old.assignmentId}`;
      const earlierArchived = (
        await read(first.nextBeforeId!)
      ).restorableInstances?.find(({ id }) => id === earlierId);
      expect(earlierArchived?.archivedAt).not.toBeNull();
      const earlierLive = await changeEmployeeInstanceLifecycle(
        context,
        earlierId,
        {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: earlierArchived!.revision,
          operation: 'restore',
          sourceRevision: earlierArchived!.revision,
        },
      );
      expect((await read()).instances[0]).toEqual(earlierLive);
      const earlier = await changeEmployeeInstanceLifecycle(
        context,
        earlierId,
        {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: earlierLive.revision,
          operation: 'archive',
        },
      );
      expect(
        (await read(first.nextBeforeId!)).restorableInstances,
      ).toContainEqual(earlier);
      await db`update allrice_employee_assignments set active=false
        where id=${old.assignmentId}`;
      expect((await read(first.nextBeforeId!)).restorableInstances).toEqual([
        archived,
      ]);
      await db`update allrice_memberships set role='viewer'
        where user_id=${user.id} and organization_id=${organizationId}`;
      expect(await read(first.nextBeforeId!)).toMatchObject({
        instances: second.instances,
        restorableInstances: [],
      });
      await db`update allrice_memberships set role='member'
        where user_id=${user.id} and organization_id=${organizationId}`;
      const restore = () =>
        changeEmployeeInstanceLifecycle(context, target.id, {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: archived.revision,
          operation: 'restore',
          sourceRevision: archived.revision,
        });
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier)
        values (${user.id},${randomUUID()},${f.admin.organizationId},'stopped','warm')`;
      try {
        await expect(restore()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(await read(first.nextBeforeId!)).toMatchObject({
          instances: second.instances,
          restorableInstances: [],
        });
        await db`update person_virtual_machines set
          organization_id=${organizationId},verified_web_slot_capacity=1
          where person_id=${user.id}`;
        await expect(restore()).rejects.toMatchObject({
          code: 'employee_port_slots_full',
        });
        expect(await read(first.nextBeforeId!)).toMatchObject({
          instances: second.instances,
          restorableInstances: [],
        });
        await db`update person_virtual_machines set
          phase='running',instance_id=${randomUUID()},native_created=true,
          egress_receipt='{}',verified_web_slot_capacity=null
          where person_id=${user.id}`;
        await expect(restore()).rejects.toMatchObject({
          code: 'employee_port_slots_full',
        });
        expect(await read(first.nextBeforeId!)).toMatchObject({
          instances: second.instances,
          restorableInstances: [],
        });
      } finally {
        await db`delete from person_virtual_machines where person_id=${user.id}`;
      }
      // The advisory VM query times out in its own savepoint. The authority
      // and historical rows were read successfully on a separate connection.
      await db.begin(async (blocker) => {
        await blocker`lock table person_virtual_machines in access exclusive mode`;
        expect(await read(first.nextBeforeId!)).toMatchObject({
          instances: second.instances,
          restorableInstances: [],
        });
      });
      await expect(restore()).resolves.toMatchObject({
        id: target.id,
        archivedAt: null,
      });
      expect((await read(first.nextBeforeId!)).restorableInstances).toEqual([]);
    } finally {
      e3HttpAuth.context = null;
      await db`delete from allrice_settings where key=${dEntryReleasePolicyKey}`;
    }
  });
  it('E3 lets only the real platform Rice owner change name/style through HTTP and chat with CAS, receipts and immutable Run profiles', async () => {
    const f = await setup(true, true),
      id = f.assignment.id;
    e3HttpAuth.context = f.a.context;
    // Load the real Web boundary at runtime, as the existing file API fixtures
    // do; its Bundler module graph is checked by the Web project.
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/[id]/route.ts';
    const { PATCH: patchInstance } = await import(routePath);
    const patch = (
      profile: Record<string, string>,
      expectedRevision: number,
      requestId = randomUUID(),
    ) =>
      patchInstance(
        new Request(`https://allrice.test/api/v1/employee-instances/${id}`, {
          method: 'PATCH',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: f.a.workspaceId,
            requestId,
            expectedRevision,
            profile,
          }),
        }),
        { params: Promise.resolve({ id }) },
      );
    const first = await profileRun(f, id, '请把名字改为小米，回答简短一点。');
    const call = {
      ...first,
      arguments: {
        expectedRevision: 1,
        name: '小米',
        expressionStyle: 'concise',
      },
    };
    const saved = await updateEmployeeProfileFromChat(call);
    expect(saved.profile).toEqual({ name: '小米', expressionStyle: 'concise' });
    expect(await updateEmployeeProfileFromChat(call)).toEqual(saved);
    expect((await getEmployeeDetails(f.a.context, id)).profile).toMatchObject({
      name: '小米',
      expressionStyle: 'concise',
    });
    const requestId = randomUUID();
    const response = await patch({ name: '小饭' }, 2, requestId);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.instance.profile).toEqual({
      name: '小饭',
      expressionStyle: 'concise',
    });
    expect(await (await patch({ name: '小饭' }, 2, requestId)).json()).toEqual(
      body,
    );
    expect((await patch({ name: 'stale' }, 2)).status).toBe(409);
    expect(
      (await patch({ capabilities: 'grant extra capabilities' }, 3)).status,
    ).toBe(400);
    const next = await profileRun(f, id, '看看资料。');
    expect(next.frozen.instance.profile).toEqual({
      name: '小饭',
      expressionStyle: 'concise',
    });
    const [old] =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${first.context.runId}`;
    expect(old!.execution_snapshot).toEqual(first.frozen);
    const listed = await listChatSessions(f.a.context, f.a.workspaceId, {
      includeEmployeeGroups: true,
    });
    expect(
      listed.sessions
        .filter((s) => s.employeeInstanceId === id)
        .map((s) => s.employeeName),
    ).toEqual(['小饭', '小饭']);
    expect(
      listed.employeeGroups!.find((g) => g.employeeInstanceId === id)
        ?.employeeName,
    ).toBe('小饭');
    const restored = await changeEmployeeInstanceLifecycle(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 3,
      operation: 'restore',
      sourceRevision: 2,
    });
    expect(restored.profile).toEqual(saved.profile);
    e3HttpAuth.context = f.b.context;
    expect((await patch({ name: 'foreign' }, 4)).status).not.toBe(200);
    expect((await getEmployeeInstance(f.a.context, id)).profile).toEqual(
      saved.profile,
    );
    expect(
      (await getEmployeeInstance(f.b.context, f.bAssignment.id)).profile,
    ).toEqual({});
  });

  function personaDocument(text: string | undefined) {
    expect(text?.startsWith('# 人设\n')).toBe(true);
    expect(Buffer.byteLength(text!, 'utf8')).toBeLessThanOrEqual(16384);
    return JSON.parse(text!.slice('# 人设\n'.length));
  }
  it('U1 Rice full persona reaches owner details, workspace and the next kernel without changing frozen history or grants', async () => {
    const f = await setup(true, true),
      id = f.assignment.id;
    const before = await profileRun(f, id, 'Synthetic baseline');
    const oldRows =
      await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${before.context.runId}`;
    expect(
      personaDocument(oldRows[0]!.prompt_snapshot.employeeDocuments.persona)
        .name,
    ).toEqual({ value: 'Platform assistant', source: 'platform_default' });
    const profile = {
      name: '本人 Rice',
      description: 'Personal description',
      appearance: {
        avatarType: 'initials',
        avatarValue: '禾',
        accentColor: 'coral',
      },
      role: 'Personal role',
      mission: 'Personal mission',
      workStyle: 'Personal working style',
      expressionStyle: 'structured',
    };
    e3HttpAuth.context = f.a.context;
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/[id]/route.ts';
    const { PATCH } = await import(routePath);
    const response = await PATCH(
      new Request(`https://allrice.test/api/v1/employee-instances/${id}`, {
        method: 'PATCH',
        headers: {
          origin: 'https://allrice.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId: f.a.workspaceId,
          expectedRevision: 1,
          requestId: randomUUID(),
          profile,
        }),
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).instance.profile).toEqual(profile);
    const [current] =
      await fixture.db`select profile from allrice_employee_instances where id=${id}`;
    expect(current!.profile).toEqual(profile);
    const details = (await getEmployeeDetails(f.a.context, id)).profile;
    expect(details).toMatchObject({
      name: profile.name,
      description: profile.description,
      appearance: profile.appearance,
      expressionStyle: profile.expressionStyle,
      isDefaultRice: true,
      identity: {
        role: profile.role,
        mission: profile.mission,
        workStyle: profile.workStyle,
      },
    });
    // Identity fields are nested in the read projection, not duplicated at top-level.
    expect(details.personalFields.sort()).toEqual(Object.keys(profile).sort());
    expect(details.editableFields?.sort()).toEqual(Object.keys(profile).sort());
    expect(details.defaults?.name).toBe('Platform assistant');
    expect(details.defaults?.role).not.toBe(profile.role);
    const hub = await getEmployeeWorkspace(f.a.context, f.a.workspaceId);
    expect(
      hub.employees.flatMap((e) => e.instances ?? []).find((i) => i.id === id)
        ?.profile,
    ).toEqual(profile);
    const next = await profileRun(f, id, 'Synthetic next task');
    expect(next.frozen.instance.profile).toEqual(profile);
    const resolved = await resolveEmployeeExecution({
      organizationId: f.a.organizationId,
      workspaceId: f.a.workspaceId,
      ownerId: f.a.user.id,
      runId: next.context.runId,
    });
    const persona = personaDocument(
      resolved.promptSnapshot.employeeDocuments?.persona,
    );
    for (const [field, value] of Object.entries(profile)) {
      if (field === 'appearance') continue;
      expect(persona[field]).toMatchObject({
        value,
        source: 'personal_override',
      });
    }
    for (const [field, value] of Object.entries(profile.appearance)) {
      expect(persona.appearance[field]).toEqual({
        value,
        source: 'personal_override',
      });
    }
    expect(persona.source).toMatchObject({
      kind: 'employee_run',
      ownerId: f.a.user.id,
      instanceId: id,
      profileRevision: 2,
      profileEligibility: 'full_identity',
    });
    expect(persona.source).toEqual(next.frozen.persona.source);
    expect(resolved.promptSnapshot).not.toHaveProperty('personalIdentity');
    const kernel = assembleEmployeeKernel({
      employeeAssignmentId: id,
      employeeVersionId: next.frozen.employee.versionId,
      sessionId: next.sessionId,
      userMessageId: next.userMessageId,
      assistantMessageId: randomUUID(),
      resolved,
    });
    const [stored] =
      await fixture.db`select prompt_snapshot from allrice_employee_runs where run_id=${next.context.runId}`;
    expect(stored!.prompt_snapshot.employeeDocuments).toEqual(
      resolved.promptSnapshot.employeeDocuments,
    );
    expect(kernel.employeeDocuments).toEqual(
      resolved.promptSnapshot.employeeDocuments,
    );
    for (const instructions of [
      kernel.systemInstructions,
      kernel.rootSystemInstructions,
    ]) {
      expect(instructions).toContain(f.source.definition.systemPrompt);
      // Source authority is global in the native Host (prompt-authority.test.mjs).
      expect(instructions).toContain(
        'Read its values and per-field sources literally.',
      );
      expect(instructions).toContain(
        'current task instructions retain their normal priority.',
      );
      expect(instructions).not.toContain(profile.name);
      expect(instructions).not.toContain(profile.mission);
      expect(instructions).not.toContain(
        'Explicit personal identity preferences',
      );
    }
    expect(next.frozen.capabilitySnapshot).toEqual(
      before.frozen.capabilitySnapshot,
    );
    expect(next.frozen.employee).toEqual(before.frozen.employee);
    expect(
      await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${before.context.runId}`,
    ).toEqual(oldRows);
    // Current owner permission remains required for the full identity write.
    await expect(
      updateEmployeeInstance(f.b.context, id, {
        workspaceId: f.b.workspaceId,
        expectedRevision: 2,
        requestId: randomUUID(),
        profile,
      }),
    ).rejects.toBeDefined();
    const restored = await changeEmployeeInstanceLifecycle(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 2,
      requestId: randomUUID(),
      operation: 'restore',
      sourceRevision: 1,
    });
    expect(restored.profile).toEqual({});
  });

  it('U1 Rice explicit reset preserves memory, Skills, scenes and receipts while following current platform defaults', async () => {
    const f = await setup(true, true),
      id = f.assignment.id;
    const profile = {
      name: 'Owner override',
      mission: 'Owner mission',
      expressionStyle: 'concise',
    };
    await updateEmployeeInstance(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile,
    });
    const scene = await savePersonalSceneSkill(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 0,
      expectedContentRef: null,
      scene: {
        id: randomUUID(),
        name: 'Retained scene',
        appliesWhen: 'Synthetic test',
      },
      procedure: {
        kind: 'procedure',
        title: 'Retained procedure',
        ...sceneSkillFixture(),
      },
      references: [],
      changeSummary: 'Synthetic setup',
    });
    const memory = await createPersonalEmployeeMemory(f.a.context, {
      workspaceId: f.a.workspaceId,
      instanceId: id,
      idempotencyKey: randomUUID(),
      summary: 'Retained personal memory',
      details: null,
    });
    // Synthetic pre-existing ordinary Skill binding, independent of profile reset.
    const installationId = randomUUID(),
      versionId = randomUUID();
    await fixture.db.begin(async (tx) => {
      await tx`insert into allrice_personal_skill_installations(id,organization_id,owner_id,name,state,current_version_id) values(${installationId},${f.a.organizationId},${f.a.user.id},'retained-skill','installed',${versionId})`;
      await tx`insert into allrice_personal_skill_versions(id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum) values(${versionId},${f.a.organizationId},${f.a.user.id},${installationId},1,'{}','Synthetic retained source','{}',${'sha256:' + 'a'.repeat(64)})`;
      await tx`insert into allrice_personal_skill_bindings(organization_id,workspace_id,owner_id,instance_id,installation_id,enabled) values(${f.a.organizationId},${f.a.workspaceId},${f.a.user.id},${id},${installationId},false)`;
    });
    const retained = async () => ({
      memory:
        await fixture.db`select * from allrice_memories where id=${memory.id}`,
      installations:
        await fixture.db`select * from allrice_personal_skill_installations where id=${installationId}`,
      versions:
        await fixture.db`select * from allrice_personal_skill_versions where id=${versionId}`,
      bindings:
        await fixture.db`select * from allrice_personal_skill_bindings where instance_id=${id}`,
      scene: await listPersonalSceneSkills(f.a.context, id),
      resource: await getPersonalSceneSkillResource(
        f.a.context,
        id,
        scene.contentRef,
        'assets/template.csv',
      ),
      originalProfile:
        await fixture.db`select * from allrice_employee_instance_revisions where instance_id=${id} and revision<=2 order by revision`,
    });
    const prior = await retained();
    const draft = await savePlatformEmployeeDraft(f.source.employeeId, {
      definition: {
        ...f.source.definition,
        name: 'New platform default',
        description: 'New platform description',
      },
    });
    await f.source.preview(f.source.employeeId);
    expect(
      (
        await publishPlatformEmployee(f.source.employeeId, {
          scope: 'assigned',
          expectedRevisionId: draft!.currentDraft!.id,
        })
      ).valid,
    ).toBe(true);
    const defaults = (await getEmployeeDetails(f.a.context, id)).profile
      .defaults!;
    expect(defaults.name).toBe('New platform default');
    expect((await getEmployeeDetails(f.a.context, id)).profile.name).toBe(
      profile.name,
    );
    // Empty PATCH retains the existing rejection; it cannot silently clear state.
    await expect(
      updateEmployeeInstance(f.a.context, id, {
        workspaceId: f.a.workspaceId,
        expectedRevision: 2,
        requestId: randomUUID(),
        profile: {},
      }),
    ).rejects.toBeDefined();
    e3HttpAuth.context = f.a.context;
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/[id]/route.ts';
    const { PATCH } = await import(routePath);
    const args = {
      workspaceId: f.a.workspaceId,
      expectedRevision: 2,
      requestId: randomUUID(),
      operation: 'reset_profile',
    };
    const reset = (body: unknown = args) =>
      PATCH(
        new Request(`https://allrice.test/api/v1/employee-instances/${id}`, {
          method: 'PATCH',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id }) },
      );
    expect((await reset({ ...args, profile: {} })).status).toBe(400);
    const response = await reset();
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt.instance).toMatchObject({ id, revision: 3, profile: {} });
    expect(await (await reset()).json()).toEqual(receipt);
    expect(await retained()).toEqual(prior);
    const current = (await getEmployeeDetails(f.a.context, id)).profile;
    expect(current).toMatchObject({
      name: defaults.name,
      description: defaults.description,
      isDefaultRice: true,
      personalFields: [],
    });
    expect(current.identity).toMatchObject({
      role: defaults.role,
      mission: defaults.mission,
      workStyle: defaults.workStyle,
    });
    expect(defaults.expressionStyle).toBe(
      f.source.definition.identity.expressionStyle,
    );
    expect(current.expressionStyle).toBe(defaults.expressionStyle);
    expect(current.overrides).toEqual({});
    expect((await getEmployeeInstance(f.a.context, id)).profile).toEqual({});
    expect((await reset({ ...args, requestId: randomUUID() })).status).toBe(
      409,
    );
    e3HttpAuth.context = f.b.context;
    expect((await reset()).status).not.toBe(200);
    e3HttpAuth.context = f.a.context;
    await fixture.db`update allrice_memberships set active=false where organization_id=${f.a.organizationId} and user_id=${f.a.user.id}`;
    expect((await reset()).status).toBe(403);
  });

  it('U1 does not grant full persona or default reset to professional general or custom by the name Rice', async () => {
    const f = await setup(true),
      id = f.assignment.id,
      custom = await f.custom('Rice');
    await fixture.db`update allrice_employee_instances set profile=${fixture.db.json({ name: 'Rice' })} where id=${id}`;
    const professional = (await getEmployeeDetails(f.a.context, id)).profile;
    expect(professional.isDefaultRice).toBe(false);
    expect(professional.editableFields).toEqual(['expressionStyle']);
    const ownCustom = (await getEmployeeDetails(f.a.context, custom.id))
      .profile;
    expect(ownCustom.isDefaultRice).toBe(false);
    expect(ownCustom.editableFields).toContain('mission');
    for (const target of [id, custom.id])
      await expect(
        updateEmployeeInstance(f.a.context, target, {
          workspaceId: f.a.workspaceId,
          expectedRevision: 1,
          requestId: randomUUID(),
          operation: 'reset_profile',
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      updateEmployeeInstance(f.a.context, id, {
        workspaceId: f.a.workspaceId,
        expectedRevision: 1,
        requestId: randomUUID(),
        profile: { mission: 'Must not widen professional authority' },
      }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect((await getEmployeeInstance(f.a.context, id)).revision).toBe(1);
    expect((await getEmployeeInstance(f.a.context, custom.id)).revision).toBe(
      1,
    );
  });

  it('U1 default Rice archive protection uses real identity before receipts or Run cancellation', async () => {
    const f = await setup(true, true),
      id = f.assignment.id;
    await updateEmployeeInstance(f.a.context, id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile: { name: 'Not called Rice' },
    });
    const run = await profileRun(f, id, 'Synthetic active task');
    const state = async () => ({
      instance:
        await fixture.db`select * from allrice_employee_instances where id=${id}`,
      revisions:
        await fixture.db`select * from allrice_employee_instance_revisions where instance_id=${id} order by revision`,
      jobs: await fixture.db`select * from allrice_jobs where run_id=${run.context.runId}`,
      run: await fixture.db`select * from allrice_runs where id=${run.context.runId}`,
    });
    const before = await state();
    expect((await getEmployeeDetails(f.a.context, id)).profile).toMatchObject({
      isDefaultRice: true,
      canArchive: false,
    });
    const args = {
      workspaceId: f.a.workspaceId,
      expectedRevision: 2,
      requestId: randomUUID(),
      operation: 'archive',
    };
    await expect(
      changeEmployeeInstanceLifecycle(f.a.context, id, args),
    ).rejects.toMatchObject({ code: 'default_protected' });
    e3HttpAuth.context = f.a.context;
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/[id]/lifecycle/route.ts';
    const { POST } = await import(routePath);
    const archive = () =>
      POST(
        new Request(
          `https://allrice.test/api/v1/employee-instances/${id}/lifecycle`,
          {
            method: 'POST',
            headers: {
              origin: 'https://allrice.test',
              'content-type': 'application/json',
            },
            body: JSON.stringify(args),
          },
        ),
        { params: Promise.resolve({ id }) },
      );
    const response = await archive();
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe(
      'DEFAULT_EMPLOYEE_PROTECTED',
    );
    expect(await state()).toEqual(before);
    e3HttpAuth.context = f.b.context;
    expect([403, 404]).toContain((await archive()).status);
    expect(await state()).toEqual(before);
    expect(
      (await getEmployeeInstanceHistory(f.a.context, id)).revisions,
    ).toHaveLength(2);
  });

  it.each(['general', 'custom'] as const)(
    'U1 allows non-default %s named Rice to archive and restore its current profile',
    async (kind) => {
      const f = await setup(true),
        id = kind === 'general' ? f.assignment.id : (await f.custom('Rice')).id;
      // Legacy label cannot confer the protected platform identity on a professional.
      if (kind === 'general')
        await fixture.db`update allrice_employee_instances set profile=${fixture.db.json({ name: 'Rice' })} where id=${id}`;
      const updated = await updateEmployeeInstance(f.a.context, id, {
        workspaceId: f.a.workspaceId,
        expectedRevision: 1,
        requestId: randomUUID(),
        profile: {
          ...(kind === 'custom'
            ? { name: 'Rice', mission: 'Preserved personal mission' }
            : {}),
          expressionStyle: 'structured',
        },
      });
      expect((await getEmployeeDetails(f.a.context, id)).profile).toMatchObject(
        { isDefaultRice: false, canArchive: true },
      );
      const archive = {
        workspaceId: f.a.workspaceId,
        expectedRevision: updated.revision,
        requestId: randomUUID(),
        operation: 'archive',
      };
      const archived = await changeEmployeeInstanceLifecycle(
        f.a.context,
        id,
        archive,
      );
      expect(archived.archivedAt).not.toBeNull();
      expect(archived.profile).toEqual(updated.profile);
      expect(
        await changeEmployeeInstanceLifecycle(f.a.context, id, archive),
      ).toEqual(archived);
      const historical = await getEmployeeInstanceForHistory(f.a.context, id);
      expect(historical.profile).toEqual(updated.profile);
      const restore = {
        workspaceId: f.a.workspaceId,
        expectedRevision: historical.revision,
        sourceRevision: historical.revision,
        requestId: randomUUID(),
        operation: 'restore',
      };
      const restored = await changeEmployeeInstanceLifecycle(
        f.a.context,
        id,
        restore,
      );
      expect(restored.archivedAt).toBeNull();
      expect(restored.profile).toEqual(updated.profile);
      expect(restored.revision).toBe(archived.revision + 1);
      expect(
        await changeEmployeeInstanceLifecycle(f.a.context, id, restore),
      ).toEqual(restored);
      expect(
        (await listEmployeeInstances(f.a.context, f.a.workspaceId)).map(
          (i) => i.id,
        ),
      ).toContain(id);
      await expect(
        changeEmployeeInstanceLifecycle(f.b.context, id, {
          ...archive,
          expectedRevision: restored.revision,
          requestId: randomUUID(),
        }),
      ).rejects.toBeDefined();
    },
  );

  it.each([false, true] as const)(
    'normal new Run admission has no legacy methods (Rice=%s)',
    async (rice) => {
      const f = await setup(true, rice),
        id = rice ? f.assignment.id : (await f.custom('Current owner')).id;
      const run = await chatRun(f, id, '以后按这份办法来做。');
      expect(
        run.frozen.capabilitySnapshot.bindings.toolNames.filter(
          (name: string) => name.startsWith('workspace.employee.method.'),
        ),
      ).toEqual([]);
      const resolved = await resolveEmployeeExecution(run.scope);
      expect(resolved.promptSnapshot.employeeDocuments).toEqual({
        schemaVersion: 2,
        persona: expect.any(String),
        user: expect.any(String),
        memory: expect.any(String),
      });
      if (rice) {
        const details = (await getEmployeeDetails(f.a.context, id)).profile;
        const persona = personaDocument(
          resolved.promptSnapshot.employeeDocuments?.persona,
        );
        expect(persona.name).toEqual({
          value: details.name,
          source: 'platform_default',
        });
        expect(persona.source).toMatchObject({
          ownerId: f.a.user.id,
          instanceId: id,
          profileRevision: 1,
          profileEligibility: 'full_identity',
        });
      }
      const kernel = assembleEmployeeKernel({
        employeeAssignmentId: run.frozen.assignment.id,
        employeeVersionId: run.frozen.employee.versionId,
        sessionId: run.sessionId,
        userMessageId: run.userMessageId,
        assistantMessageId: randomUUID(),
        resolved,
      });
      expect(kernel.employeeDocuments).toEqual(
        resolved.promptSnapshot.employeeDocuments,
      );
      expect(kernel.systemInstructions).not.toContain(
        'The three method tools inspect, save_candidate and restore_candidate',
      );
      expect(
        (
          await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${run.scope.runId}`
        )[0]!.execution_snapshot,
      ).toEqual(run.frozen);
      expect(
        await fixture.db`select id from allrice_employee_content_sets where instance_id=${id}`,
      ).toHaveLength(0);
      await run.finish();
    },
  );

  it('U1 keeps the legacy unconfirmed content HTTP boundary closed for Rice', async () => {
    const f = await setup(true, true),
      id = f.assignment.id;
    e3HttpAuth.context = f.a.context;
    const routePath =
      '../../../../apps/web/app/api/v1/employee-content/route.ts';
    const { POST: postInstanceContent } = await import(routePath);
    const response = await postInstanceContent(
      new Request(
        `https://allrice.test/api/v1/employee-instances/${id}/content`,
        {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workspaceId: f.a.workspaceId,
            requestId: randomUUID(),
            setId: randomUUID(),
            operation: 'save_draft',
            expectedRevision: 0,
            ownership: {
              scope: 'personal',
              organizationId: f.a.organizationId,
              ownerId: f.a.user.id,
            },
            target: { kind: 'instance', instanceId: id },
            manifest: {
              schemaVersion: 1,
              common: [],
              scenes: [],
              declaredConflicts: [],
            },
            textEdits: [],
            changeSummary: 'Synthetic authorized personal method',
          }),
        },
      ),
    );
    expect(response.status).toBe(403);
    expect(
      await fixture.db`select id from allrice_employee_content_sets where instance_id=${id}`,
    ).toHaveLength(0);
  });

  it('U1 gives Rice and owner custom the same exact personal package HTTP, resource and runtime reads', async () => {
    const f = await setup(true, true),
      custom = await f.custom('My workflow employee');
    e3HttpAuth.context = f.a.context;
    const routePath =
      '../../../../apps/web/app/api/v1/employee-instances/[id]/scene-skills/route.ts';
    const { GET } = await import(routePath);
    const body = {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 0,
      expectedContentRef: null,
      scene: {
        id: randomUUID(),
        name: 'Synthetic workflow',
        appliesWhen: 'Synthetic test only',
      },
      procedure: {
        kind: 'procedure',
        title: 'Synthetic procedure',
        ...sceneSkillFixture(),
      },
      references: [],
      changeSummary: 'Owner package',
    };
    const save = (id: string) =>
      savePersonalSceneSkill(f.a.context, id, {
        ...body,
        requestId: randomUUID(),
      });
    await save(f.assignment.id);
    const riceSkills = await listPersonalSceneSkills(
      f.a.context,
      f.assignment.id,
    );
    expect(riceSkills.skills).toHaveLength(1);
    const ref = riceSkills.skills[0]!.contentRef;
    expect(typeof ref).toBe('string');
    if (!ref)
      throw new Error('Rice personal package must expose an exact contentRef');
    const readHttp = (selection: Record<string, string>) =>
      GET(
        new Request(
          `https://allrice.test/api/v1/employee-instances/${f.assignment.id}/scene-skills?${new URLSearchParams(selection)}`,
        ),
        { params: Promise.resolve({ id: f.assignment.id }) },
      );
    const directory = await readHttp({});
    expect(directory.status).toBe(200);
    expect((await directory.json()).skills[0].contentRef).toBe(ref);
    const exactHttp = await readHttp({
      contentRef: ref,
      resourcePath: 'assets/template.csv',
    });
    expect(exactHttp.status).toBe(200);
    expect(
      Buffer.from((await exactHttp.json()).contentBase64, 'base64').toString(),
    ).toContain('synthetic');
    const skill = await inspectPersonalSceneSkill(
      f.a.context,
      f.assignment.id,
      ref,
    );
    expect(skill.contentRef).toBe(ref);
    const resource = await getPersonalSceneSkillResource(
      f.a.context,
      f.assignment.id,
      ref,
      'assets/template.csv',
    );
    expect(Buffer.from(resource.contentBase64, 'base64').toString()).toContain(
      'synthetic',
    );
    await expect(
      inspectPersonalSceneSkill(f.b.context, f.assignment.id, ref),
    ).rejects.toThrow();
    const run = await chatRun(f, f.assignment.id, '使用本人工作场景。');
    expect(run.frozen.content.personalScenes).toBe(true);
    const worker = {
      jobId: run.context.jobId,
      workerId: run.context.worker.id,
      attempt: run.worker.attempt,
      leaseToken: run.worker.leaseToken,
    };
    await acquireConversationRuntime({
      ...run.scope,
      workerId: worker.workerId,
      configChecksum: `sha256:${'c'.repeat(64)}`,
      compactThresholdTokens: 40000,
    });
    await loadPersonalRuntimeSceneSkill(
      run.scope,
      run.runtime.generationId,
      { sceneId: body.scene.id },
      worker,
    );
    await loadPersonalRuntimeSceneSkill(
      run.scope,
      run.runtime.generationId,
      { contentRef: ref, resourcePath: 'assets/template.csv' },
      worker,
    );
    const [read] =
      await fixture.db`select content_scene_state from allrice_employee_runs where run_id=${run.context.runId}`;
    expect(read!.content_scene_state.reads[0].personal).toMatchObject({
      contentRef: ref,
      contentRead: true,
      resources: [{ path: 'assets/template.csv' }],
    });
    expect(
      await listPersonalSceneReads(f.a.context, f.assignment.id),
    ).toBeDefined();
    await run.finish();
    await save(custom.id);
    expect(
      (await listPersonalSceneSkills(f.a.context, custom.id)).skills,
    ).toHaveLength(1);
    await fixture.db`update allrice_employee_content_publications set invalidated_at=clock_timestamp()
      where set_id in (select id from allrice_employee_content_sets where instance_id=${f.assignment.id})`;
    await expect(
      inspectPersonalSceneSkill(f.a.context, f.assignment.id, ref),
    ).rejects.toThrow();
    await expect(
      getPersonalSceneSkillResource(
        f.a.context,
        f.assignment.id,
        ref,
        'assets/template.csv',
      ),
    ).rejects.toThrow();
    expect(
      (await readHttp({ contentRef: ref, resourcePath: 'assets/template.csv' }))
        .status,
    ).toBe(404);
    expect(
      (await listPersonalSceneSkills(f.a.context, custom.id)).skills,
    ).toHaveLength(1);
    expect(
      (
        await fixture.db`select content_scene_state from allrice_employee_runs where run_id=${run.context.runId}`
      )[0]!.content_scene_state,
    ).toEqual(read!.content_scene_state);
  });

  it('upgrades Rice through its established tenant alias without allowing the alias to rename the platform identity', async () => {
    const source = await createEmployeeAdministrationFixture(fixture.db);
    const [rice] =
      await fixture.db`select id from allrice_platform_employees where employee_key='rice'`;
    const employeeId = rice!.id as string;
    const definition = { ...source.definition, key: 'rice' };
    await savePlatformEmployeeDraft(employeeId, { definition });
    await source.preview(employeeId);
    expect((await source.publish(employeeId)).valid).toBe(true);
    const assigned = async () => fixture.db`
      select e.id, e.employee_key, e.name from allrice_employees e
      join allrice_platform_employee_tenant_assignments d on d.tenant_employee_id=e.id
      where d.employee_id=${employeeId} and d.workspace_id=${source.workspaceId}`;
    const before = await assigned();
    expect(before).toHaveLength(1);
    expect(before[0]!.employee_key).toBe('default-assistant');
    await savePlatformEmployeeDraft(employeeId, {
      definition: { ...definition, name: 'Updated Rice' },
    });
    await source.preview(employeeId);
    expect((await source.publish(employeeId)).valid).toBe(true);
    expect(await assigned()).toEqual([{ ...before[0], name: 'Updated Rice' }]);
    await expect(
      savePlatformEmployeeDraft(employeeId, {
        definition: { ...definition, key: 'default-assistant' },
      }),
    ).rejects.toThrow('platform_employee_materialized_key_immutable');
  });
  it('keeps an unpublished draft rename from blocking repeated deployment of the published identity', async () => {
    const source = await createEmployeeAdministrationFixture(fixture.db);
    await source.preview();
    expect(
      (await publishPlatformEmployee(source.employeeId, { scope: 'assigned' }))
        .valid,
    ).toBe(true);
    const draftKey = `draft-${randomUUID()}`;
    await savePlatformEmployeeDraft(source.employeeId, {
      definition: { ...source.definition, key: draftKey },
    });
    await assignPublishedPlatformEmployeeToWorkspace(
      draftKey,
      source.workspaceId,
    );
    const another = await principal();
    await assignPublishedPlatformEmployeeToWorkspace(
      draftKey,
      another.workspaceId,
    );
    const deployed =
      await fixture.db`select e.employee_key from allrice_platform_employee_tenant_assignments d
      join allrice_employees e on e.id=d.tenant_employee_id where d.employee_id=${source.employeeId}`;
    expect(deployed).toHaveLength(2);
    expect(
      deployed.every((x) => x.employee_key === source.definition.key),
    ).toBe(true);
    await expect(
      savePlatformEmployeeDraft(source.employeeId, {
        definition: source.definition,
      }),
    ).resolves.toBeDefined();
  });
  it('rejects materialized template key changes without detaching instance or content identities', async () => {
    const f = await setup(),
      i = await f.custom('Stable');
    await expect(
      savePlatformEmployeeDraft(f.source.employeeId, {
        definition: { ...f.source.definition, key: 'different-key' },
        expectedRevisionId: f.source.revisionId,
      }),
    ).rejects.toThrow('platform_employee_materialized_key_immutable');
    expect(await getEmployeeInstance(f.a.context, i.id)).toEqual(i);
  });
  it.each([
    'tenant',
    'platform',
    'legacy_assignments',
    'legacy_status',
    'quality_release',
  ] as const)(
    'persistently cancels queued/running/parked jobs on %s withdrawal even after immediate reassignment',
    async (path) => {
      const f = await setup(),
        i = await f.custom('Revocation');
      const runs = [];
      for (const status of ['queued', 'running', 'waiting_approval']) {
        const s = await f.session(i.id),
          sent = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
            text: 'Synthetic task',
            clientMessageId: randomUUID(),
          });
        await fixture.db`update allrice_jobs set status=${status} where run_id=${sent.run.id}`;
        runs.push(sent.run.id);
      }
      vi.stubEnv(
        'ALLRICE_PLATFORM_ADMIN_EMAILS',
        `${f.admin.user.email},${f.a.user.email}`,
      );
      const [a] =
        await fixture.db`select employee_id from allrice_employee_assignments where id=${f.assignment.id}`;
      if (path === 'tenant') {
        await f.change('withdraw');
        await f.change('assign');
      } else if (path === 'platform') {
        await disablePlatformEmployee(
          f.source.employeeId,
          { reason: 'Synthetic revocation' },
          'synthetic-platform',
        );
        const saved = await savePlatformEmployeeDraft(f.source.employeeId, {
          definition: f.source.definition,
          expectedRevisionId: f.source.revisionId,
        });
        await f.source.preview();
        await publishPlatformEmployee(f.source.employeeId, {
          scope: 'assigned',
          expectedRevisionId: saved!.currentDraft!.id,
        });
        await f.change('assign');
      } else if (path === 'legacy_assignments') {
        await manageEmployeeAssignments(f.a.context, {
          workspaceId: f.a.workspaceId,
          employeeId: a!.employee_id,
          userIds: [f.b.user.id],
        });
        await manageEmployeeAssignments(f.a.context, {
          workspaceId: f.a.workspaceId,
          employeeId: a!.employee_id,
          userIds: [f.a.user.id, f.b.user.id],
        });
      } else if (path === 'quality_release') {
        await updateEmployeeRelease(f.a.context, {
          workspaceId: f.a.workspaceId,
          employeeId: a!.employee_id,
          action: 'disable',
        });
        await updateEmployeeRelease(f.a.context, {
          workspaceId: f.a.workspaceId,
          employeeId: a!.employee_id,
          action: 'rollback',
        });
      } else {
        await updateEmployeeStatus(f.a.context, a!.employee_id, {
          workspaceId: f.a.workspaceId,
          status: 'archived',
        });
        await f.change('assign');
      }
      expect((await getEmployeeInstance(f.a.context, i.id)).id).toBe(i.id);
      const jobs =
        await fixture.db`select cancel_requested_at from allrice_jobs where run_id in ${fixture.db(runs)}`;
      expect(jobs).toHaveLength(3);
      expect(jobs.every((j) => j.cancel_requested_at)).toBe(true);
    },
  );
  it('retries the entire withdrawal without waiting in reverse order on a worker job SHARE lock', async () => {
    const f = await setup(),
      i = await f.custom('Concurrent'),
      s = await f.session(i.id);
    const sent = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
      text: 'Synthetic task',
      clientMessageId: randomUUID(),
    });
    vi.stubEnv(
      'ALLRICE_PLATFORM_ADMIN_EMAILS',
      `${f.admin.user.email},${f.a.user.email}`,
    );
    const [a] =
      await fixture.db`select employee_id from allrice_employee_assignments where id=${f.assignment.id}`;
    const holding = gate(),
      attempting = gate();
    let attempts = 0;
    const original = queue.requestEmployeeAccessCancellationTransaction;
    const spy = vi
      .spyOn(queue, 'requestEmployeeAccessCancellationTransaction')
      .mockImplementation(async (...args) => {
        attempts++;
        attempting.resolve();
        return original(...args);
      });
    const worker = fixture.db.begin(async (tx) => {
      await tx`select id from allrice_jobs where run_id=${sent.run.id} for share`;
      holding.resolve();
      await attempting.promise;
      await tx`set local lock_timeout='1500ms'`;
      await tx`select id from allrice_employees where id=${a!.employee_id} for share`;
    });
    try {
      await holding.promise;
      const withdrawal = updateEmployeeStatus(f.a.context, a!.employee_id, {
        workspaceId: f.a.workspaceId,
        status: 'archived',
      });
      await expect(Promise.all([worker, withdrawal])).resolves.toBeDefined();
      expect(attempts).toBeGreaterThan(1);
      expect(
        (
          await fixture.db`select cancel_requested_at from allrice_jobs where run_id=${sent.run.id}`
        )[0]!.cancel_requested_at,
      ).not.toBeNull();
    } finally {
      attempting.resolve();
      spy.mockRestore();
      await worker;
    }
  });
  it('acquires job NOWAIT before canceling native operations that refresh the task clock', async () => {
    for (const flag of [
      'ALLRICE_ASSISTANTS_ENABLED',
      'ALLRICE_LOCAL_COMMAND_ENABLED',
      'ALLRICE_RUNTIME_POLICY_ENABLED',
      'ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED',
    ])
      vi.stubEnv(flag, '1');
    const f = await createLocalCommandFixture(fixture.db);
    const operation = await f.create();
    const operationId = operation.snapshot.binding.attempt.operationId;
    await f.db`insert into allrice_task_clocks(run_id,organization_id,workspace_id,policy)
      values(${f.rootRunId},${f.org},${f.workspace},${f.db.json({ ...resolveTaskRuntimePolicy([]) })})`;
    const [user] =
      await f.db`select email from allrice_users where id=${f.user}`;
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
    const context = await authenticateSession(
      (await createSession(f.user)).token,
      {
        organizationId: f.org,
        workspaceId: f.workspace,
      },
    );
    if (!context) throw Error('fixture_login');
    const holding = gate(),
      attempting = gate();
    let attempts = 0;
    const original = queue.requestEmployeeAccessCancellationTransaction;
    const spy = vi
      .spyOn(queue, 'requestEmployeeAccessCancellationTransaction')
      .mockImplementation(async (...args) => {
        attempts++;
        attempting.resolve();
        return original(...args);
      });
    // Browser authority owns job SHARE before reading employee authority, and
    // has no runtime root lock. Cancellation must release its employee lock
    // before waiting for this transaction, even when ledger.append updates the
    // task clock (and therefore the job) inside root cancellation.
    const browser = f.db.begin(async (tx) => {
      await tx`select id from allrice_jobs where run_id=${f.rootRunId} for share`;
      holding.resolve();
      await attempting.promise;
      await tx`set local lock_timeout='1500ms'`;
      await tx`select id from allrice_employees where id=${f.employee} for share`;
    });
    void browser.catch(() => undefined);
    try {
      await holding.promise;
      const withdrawal = updateEmployeeStatus(context, f.employee, {
        workspaceId: f.workspace,
        status: 'archived',
      });
      const result = await Promise.allSettled([browser, withdrawal]);
      expect(result.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(attempts).toBeGreaterThan(1);
      const [job] =
        await f.db`select cancel_requested_at from allrice_jobs where run_id=${f.rootRunId}`;
      const [root] =
        await f.db`select cancel_requested_at from allrice_runtime_roots where root_run_id=${f.rootRunId}`;
      const [op] =
        await f.db`select snapshot->>'status' as status from allrice_runtime_operations where id=${operationId}`;
      expect(job!.cancel_requested_at).not.toBeNull();
      expect(root!.cancel_requested_at).not.toBeNull();
      expect(['canceled', 'cancel_requested']).toContain(op!.status);
    } finally {
      attempting.resolve();
      spy.mockRestore();
      await browser.catch(() => undefined);
    }
  });
  it('reports contention with no partial archive, then accepts the same request after the worker releases its lock', async () => {
    const f = await setup(),
      i = await f.custom('Atomic'),
      s = await f.session(i.id);
    const sent = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
      text: 'Synthetic task',
      clientMessageId: randomUUID(),
    });
    const held = gate(),
      release = gate();
    const worker = fixture.db.begin(async (tx) => {
      await tx`select id from allrice_jobs where run_id=${sent.run.id} for share`;
      held.resolve();
      await release.promise;
    });
    const input = {
      workspaceId: f.a.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      operation: 'archive',
    };
    try {
      await held.promise;
      await expect(
        changeEmployeeInstanceLifecycle(f.a.context, i.id, input),
      ).rejects.toThrow('employee_access_busy');
      expect(await getEmployeeInstance(f.a.context, i.id)).toEqual(i);
      expect(
        (await getEmployeeInstanceHistory(f.a.context, i.id)).revisions,
      ).toHaveLength(1);
      expect(
        (
          await fixture.db`select cancel_requested_at from allrice_jobs where run_id=${sent.run.id}`
        )[0]!.cancel_requested_at,
      ).toBeNull();
    } finally {
      release.resolve();
      await worker;
    }
    expect(
      (await changeEmployeeInstanceLifecycle(f.a.context, i.id, input))
        .revision,
    ).toBe(2);
  });
  it('stores the chosen employee name and palette in the instance, revision and reloaded workspace', async () => {
    const f = await setup();
    const input = {
      ...f.input('𠮷野财务助手'),
      profile: {
        name: '𠮷野财务助手',
        expressionStyle: 'structured',
        appearance: {
          avatarType: 'initials',
          avatarValue: '𠮷',
          accentColor: 'coral',
        },
      },
    };
    const created = await createEmployeeInstance(f.a.context, input);
    expect(created.profile).toEqual(input.profile);
    expect(
      (await getEmployeeInstance(f.a.context, created.id)).profile,
    ).toEqual(input.profile);
    const [stored] =
      await fixture.db`select profile from allrice_employee_instances where id=${created.id}`;
    expect(stored!.profile).toEqual(input.profile);
    expect(
      (await getEmployeeInstanceHistory(f.a.context, created.id)).revisions[0]!
        .profile,
    ).toEqual(input.profile);
    const hub = await getEmployeeWorkspace(f.a.context, f.a.workspaceId);
    expect(
      hub.employees
        .flatMap((e) => e.instances ?? [])
        .find((i) => i.id === created.id)?.profile,
    ).toEqual(input.profile);
    expect(await createEmployeeInstance(f.a.context, input)).toEqual(created);
    await expect(
      createEmployeeInstance(f.a.context, {
        ...input,
        profile: {
          ...input.profile,
          appearance: { ...input.profile.appearance, accentColor: 'blue' },
        },
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    await expect(
      getEmployeeInstance(f.b.context, created.id),
    ).rejects.toBeDefined();
  });
  it('serializes duplicate creation and default mapping; retry returns the original creation after rename', async () => {
    const f = await setup(),
      input = f.input('Original');
    const created = await Promise.all(
      [1, 2, 3].map(() => createEmployeeInstance(f.a.context, input)),
    );
    expect(new Set(created.map((i) => i.id)).size).toBe(1);
    const original = created[0]!;
    const renamed = await updateEmployeeInstance(f.a.context, original.id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile: { name: 'Renamed' },
    });
    expect(renamed.profile.name).toBe('Renamed');
    expect(await createEmployeeInstance(f.a.context, input)).toEqual(original);
    await expect(
      createEmployeeInstance(f.a.context, {
        ...input,
        profile: { name: 'Different' },
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    await Promise.all(
      [1, 2, 3].map(() =>
        ensureGeneralEmployeeInstance(fixture.db, f.assignment.id),
      ),
    );
    expect(
      await fixture.db`select id from allrice_employee_instances where assignment_id=${f.assignment.id} and kind='general'`,
    ).toHaveLength(1);
  });
  it('uses optimistic revisions and stable update retries, without accepting authority or tool configuration', async () => {
    const f = await setup(),
      instance = await f.custom('Review');
    const edit = {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile: { name: 'Revision two', role: 'Data reviewer' },
    };
    const edits = [
      edit,
      { ...edit, requestId: randomUUID(), profile: { name: 'Competing' } },
    ];
    const outcomes = await Promise.allSettled(
      edits.map((i) => updateEmployeeInstance(f.a.context, instance.id, i)),
    );
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const winner = outcomes.findIndex((r) => r.status === 'fulfilled');
    const response = (
      outcomes[winner] as PromiseFulfilledResult<
        Awaited<ReturnType<typeof updateEmployeeInstance>>
      >
    ).value;
    const acceptedEdit = edits[winner]!;
    await updateEmployeeInstance(f.a.context, instance.id, {
      ...edit,
      requestId: randomUUID(),
      expectedRevision: 2,
      profile: { name: 'Revision three' },
    });
    expect(
      await updateEmployeeInstance(f.a.context, instance.id, acceptedEdit),
    ).toEqual(response);
    await expect(
      updateEmployeeInstance(f.a.context, instance.id, {
        ...acceptedEdit,
        profile: { name: 'Tampered retry' },
      }),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
    for (const key of [
      'modelPolicy',
      'toolNames',
      'securityPolicy',
      'maintenanceLevel',
    ]) {
      expect(
        EmployeeInstanceProfileSchema.safeParse({
          name: 'Name',
          [key]: 'elevated',
        }).success,
      ).toBe(false);
    }
    await expect(
      updateEmployeeInstance(f.b.context, instance.id, edit),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
  it('projects current Run IDs on employee pages and preserves a queued successor after the first Run ends', async () => {
    const f = await setup(),
      one = await f.custom('Sidebar activity');
    const first = await profileRun(f, one.id, '请继续整理这份资料。');
    const successor = await sendChatMessage(
      f.a.context,
      f.a.workspaceId,
      first.sessionId,
      {
        text: '接着核对下一份资料。',
        clientMessageId: randomUUID(),
        deliveryMode: 'follow_up',
      },
    );
    expect(successor.delivery).toBe('follow_up');
    const idle = await f.session(one.id);
    const page = await listChatSessions(f.a.context, f.a.workspaceId, {
      employeeInstanceId: one.id,
      limit: 1,
    });
    expect(page.sessions[0]).toMatchObject({
      id: idle.id,
      running: false,
      activeRunIds: [],
    });
    expect(page.nextCursor).not.toBeNull();
    const deeper = await listChatSessions(f.a.context, f.a.workspaceId, {
      employeeInstanceId: one.id,
      limit: 1,
      cursor: page.nextCursor!,
    });
    const ids = [first.context.runId, successor.run.id].sort();
    expect(deeper.sessions).toEqual([
      expect.objectContaining({
        id: first.sessionId,
        running: true,
        activeRunIds: ids,
      }),
    ]);
    const activity = async () =>
      (await getEmployeeWorkspace(f.a.context, f.a.workspaceId)).sessions.find(
        (row) => row.id === first.sessionId,
      )!;
    expect(await activity()).toMatchObject({
      running: true,
      activeRunIds: ids,
    });
    await queue.completeJob({
      workerId: first.context.worker.id,
      jobId: first.context.jobId,
      leaseToken: first.worker.leaseToken,
      result: { text: '合成完成' },
    });
    expect(await activity()).toMatchObject({
      running: true,
      activeRunIds: [successor.run.id],
    });
    const next = await listChatSessions(f.a.context, f.a.workspaceId, {
      employeeInstanceId: one.id,
    });
    expect(
      next.sessions.find((row) => row.id === first.sessionId),
    ).toMatchObject({ running: true, activeRunIds: [successor.run.id] });
    expect(
      (
        await listChatSessions(f.b.context, f.b.workspaceId, {
          employeeInstanceId: one.id,
        })
      ).sessions,
    ).toEqual([]);
    expect(
      (await getEmployeeWorkspace(f.b.context, f.b.workspaceId)).sessions.some(
        (row) => row.id === first.sessionId,
      ),
    ).toBe(false);
    const cancellation = await queue.cancelRun(
      f.a.context,
      f.a.workspaceId,
      successor.run.id,
      {
        reason: 'Synthetic sidebar test cleanup',
      },
    );
    expect(cancellation).toMatchObject({
      status: 'queued',
      cancelRequestedAt: expect.any(String),
    });
    expect(await activity()).toMatchObject({
      running: true,
      activeRunIds: [successor.run.id],
    });
    await queue.maintainQueue();
    expect(
      await queue.getRun(f.a.context, f.a.workspaceId, successor.run.id),
    ).toMatchObject({
      status: 'canceled',
    });
    expect(await activity()).toMatchObject({
      running: false,
      activeRunIds: [],
    });
    expect(
      (
        await listChatSessions(f.a.context, f.a.workspaceId, {
          employeeInstanceId: one.id,
        })
      ).sessions.find((row) => row.id === first.sessionId),
    ).toMatchObject({ running: false, activeRunIds: [] });
    await fixture.db`update allrice_memberships set active=false where user_id=${f.a.user.id} and organization_id=${f.a.organizationId}`;
    await expect(
      listChatSessions(f.a.context, f.a.workspaceId),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });

  it('binds each Session and paginated sidebar group to the chosen instance and rejects cross-instance Session replay', async () => {
    const f = await setup(),
      one = await f.custom('Weekly'),
      two = await f.custom('Monthly');
    const first = await f.session(one.id),
      second = await f.session(two.id),
      third = await f.session(one.id);
    expect(first.employeeAssignmentId).toBe(f.assignment.id);
    expect(first.employeeInstanceId).toBe(one.id);
    const all = await listChatSessions(f.a.context, f.a.workspaceId, {
      includeEmployeeGroups: true,
    });
    expect(all.employeeGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          employeeInstanceId: one.id,
          employeeName: 'Weekly',
          count: 2,
        }),
        expect.objectContaining({
          employeeInstanceId: two.id,
          employeeName: 'Monthly',
          count: 1,
        }),
      ]),
    );
    const page = await listChatSessions(f.a.context, f.a.workspaceId, {
      employeeInstanceId: one.id,
      limit: 1,
    });
    const next = await listChatSessions(f.a.context, f.a.workspaceId, {
      employeeInstanceId: one.id,
      limit: 1,
      cursor: page.nextCursor!,
    });
    expect(
      [...page.sessions, ...next.sessions].map((s) => s.id).sort(),
    ).toEqual([first.id, third.id].sort());
    expect(second.employeeInstanceId).toBe(two.id);
    await expect(
      createAssignedChatSession(
        f.a.context,
        {
          workspaceId: f.a.workspaceId,
          employeeAssignmentId: f.assignment.id,
          employeeInstanceId: two.id,
        },
        { sessionId: first.id },
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      createChatSession(f.b.context, {
        workspaceId: f.b.workspaceId,
        employeeInstanceId: one.id,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      createChatSession(f.a.context, {
        workspaceId: f.a.workspaceId,
        employeeAssignmentId: f.bAssignment.id,
        employeeInstanceId: one.id,
      }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    // The database also rejects a forged owner/assignment association.
    await expect(
      fixture.db`update allrice_chat_sessions set employee_instance_id=${f.bAssignment.id} where id=${first.id}`,
    ).rejects.toMatchObject({ code: '23503' });
  });
  it('freezes personal metadata and exact source in the actual Run, preserving retries after a personal edit', async () => {
    const f = await setup(),
      i = await f.custom('Original instance'),
      s = await f.session(i.id);
    const input = {
      text: 'Read installed synthetic skill',
      clientMessageId: randomUUID(),
      deliveryMode: 'follow_up',
    };
    const sent = await sendChatMessage(
      f.a.context,
      f.a.workspaceId,
      s.id,
      input,
    );
    const [before] =
      await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
    expect(before!.execution_snapshot.instance).toMatchObject({
      id: i.id,
      revision: 1,
      profile: { name: 'Original instance' },
      source: i.source,
    });
    await updateEmployeeInstance(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile: { name: 'New instance name' },
    });
    expect(
      (await sendChatMessage(f.a.context, f.a.workspaceId, s.id, input)).run.id,
    ).toBe(sent.run.id);
    const next = await sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
      ...input,
      clientMessageId: randomUUID(),
      text: 'Next task',
    });
    const [nextRow] =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id=${next.run.id}`;
    expect(nextRow!.execution_snapshot.instance).toMatchObject({
      id: i.id,
      revision: 2,
      profile: { name: 'New instance name' },
    });
    expect(
      (
        await fixture.db`select execution_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`
      )[0],
    ).toEqual(before);
  });
  it('keeps personal identity through publication, recording creation source separately from the current run source', async () => {
    const f = await setup(),
      i = await f.custom('My reviewer'),
      s = await f.session(i.id);
    const saved = await savePlatformEmployeeDraft(f.source.employeeId, {
      definition: { ...f.source.definition, description: 'Updated template' },
      expectedRevisionId: f.source.revisionId,
    });
    await f.source.preview();
    expect(
      (
        await publishPlatformEmployee(f.source.employeeId, {
          scope: 'assigned',
          expectedRevisionId: saved!.currentDraft!.id,
        })
      ).valid,
    ).toBe(true);
    const updated = await getEmployeeInstance(f.a.context, i.id);
    expect(updated).toMatchObject({
      id: i.id,
      revision: 1,
      profile: i.profile,
      creationSource: i.creationSource,
    });
    expect(updated.source).toMatchObject({
      kind: 'platform',
      templateRevisionId: saved!.currentDraft!.id,
    });
    expect(updated.source.employeeVersionId).not.toBe(
      i.source.employeeVersionId,
    );
    const snapshot = await prepareEmployeeInstanceSnapshot(
      f.a.context,
      s.id,
      f.assignment.id,
      updated.source.employeeVersionId,
    );
    expect(snapshot.source).toEqual(updated.source);
    await expect(
      prepareEmployeeInstanceSnapshot(
        f.a.context,
        s.id,
        f.assignment.id,
        i.source.employeeVersionId,
      ),
    ).rejects.toMatchObject({ code: 'instance_conflict' });
  });
  it('rechecks changed metadata, owner, Session binding, assignment withdrawal and current login before admission', async () => {
    const f = await setup(),
      i = await f.custom('Review'),
      s = await f.session(i.id);
    const snapshot = await prepareEmployeeInstanceSnapshot(
      f.a.context,
      s.id,
      f.assignment.id,
      i.source.employeeVersionId,
    );
    const admit = () =>
      fixture.db.begin((tx) =>
        assertEmployeeInstanceAdmission(tx, f.a.context, s.id, snapshot),
      );
    await admit();
    await expect(
      fixture.db.begin((tx) =>
        assertEmployeeInstanceAdmission(tx, f.b.context, s.id, snapshot),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const other = await f.session((await f.custom('Other')).id);
    await expect(
      fixture.db.begin((tx) =>
        assertEmployeeInstanceAdmission(tx, f.a.context, other.id, snapshot),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await updateEmployeeInstance(f.a.context, i.id, {
      workspaceId: f.a.workspaceId,
      expectedRevision: 1,
      requestId: randomUUID(),
      profile: { name: 'Changed while preparing' },
    });
    await expect(admit()).rejects.toMatchObject({ code: 'instance_conflict' });
    await f.change('withdraw');
    await expect(admit()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(f.session(i.id)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await f.change('assign');
    await revokeSession(f.a.login.token);
    await expect(
      createEmployeeInstance(f.a.context, f.input('Revoked login')),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  });
  it('keeps scheduled work independent of browser logins while rechecking current membership', async () => {
    const f = await setup();
    await revokeSession(f.a.login.token);
    await expect(
      createEmployeeInstance(f.a.context, f.input('Expired')),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    // The actual receipt -> Run/Job/history path is covered by the recurring
    // integration suite. Here retain this fixture's current identity gate,
    // without using the retired legacy due scanner to manufacture a Run.
    const authority = () =>
      fixture.db.begin((tx) =>
        lockSchedulePrincipal(
          tx,
          {
            organizationId: f.a.organizationId,
            workspaceId: f.a.workspaceId,
            ownerId: f.a.user.id,
          },
          randomUUID(),
        ),
      );
    const principal = await authority();
    expect(principal.actor).toEqual({ type: 'user', id: f.a.user.id });
    expect(principal).not.toHaveProperty('sessionId');
    expect(principal).not.toHaveProperty('authenticatedAt');
    await fixture.db`update allrice_memberships set active=false where user_id=${f.a.user.id} and organization_id=${f.a.organizationId}`;
    await expect(authority()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  });
  it('serializes simultaneous actual task admissions for one user across two instances without a lock upgrade deadlock', async () => {
    const f = await setup(),
      a = await f.session((await f.custom('A')).id),
      b = await f.session((await f.custom('B')).id);
    const result = await Promise.all(
      [a, b].map((s) =>
        sendChatMessage(f.a.context, f.a.workspaceId, s.id, {
          text: 'Independent task',
          clientMessageId: randomUUID(),
          deliveryMode: 'follow_up',
        }),
      ),
    );
    expect(new Set(result.map((r) => r.run.id)).size).toBe(2);
    const rows =
      await fixture.db`select execution_snapshot from allrice_employee_runs where run_id in ${fixture.db(result.map((r) => r.run.id))}`;
    expect(rows.map((r) => r.execution_snapshot.instance.id).sort()).toEqual(
      [a.employeeInstanceId, b.employeeInstanceId].sort(),
    );
  }, 30000);
  it('serializes task admission before downstream folder authority takes user SHARE', async () => {
    const f = await setup(),
      a = await f.session((await f.custom('Folder A')).id),
      b = await f.session((await f.custom('Folder B')).id);
    const calls = new Map<string, number>();
    // Isolate the folder-authority port's lock behaviour. Actual folder grant,
    // import and lost-ACK checks remain in folder-triggers.integration.test.ts.
    const spy = vi
      .spyOn(folderTriggers, 'assertFolderTriggerMessage')
      .mockImplementation(async (tx, eventId, context) => {
        await tx`select id from allrice_users where id=${context.actor.id} for share`;
        const n = (calls.get(eventId) ?? 0) + 1;
        calls.set(eventId, n);
        if (n === 2) {
          // At queue admission another event must be unable to acquire SHARE.
          // Otherwise both events could subsequently wait on a lock upgrade.
          await expect(
            fixture.db.begin(async (probe) => {
              await probe`select id from allrice_users where id=${context.actor.id} for share nowait`;
            }),
          ).rejects.toMatchObject({ code: '55P03' });
        }
      });
    try {
      const result = await Promise.all(
        [a, b].map((s) => {
          const eventId = randomUUID();
          return sendChatMessage(
            f.a.context,
            f.a.workspaceId,
            s.id,
            {
              text: 'Folder task',
              clientMessageId: eventId,
              deliveryMode: 'follow_up',
            },
            { folderEventId: eventId },
          );
        }),
      );
      expect(new Set(result.map((r) => r.run.id)).size).toBe(2);
      expect([...calls.values()]).toEqual([2, 2]);
    } finally {
      spy.mockRestore();
    }
  });
  const gate = <T = void>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    return { promise, resolve, reject };
  };
  async function waitingOnLock(pid: number) {
    await expect
      .poll(
        async () =>
          (
            await fixture.db`select wait_event_type from pg_stat_activity where pid=${pid}`
          )[0]?.wait_event_type,
        { timeout: 2000, interval: 10 },
      )
      .toBe('Lock');
  }
  it('admits while a workbench writer waits on the same identity, without a Session→user lock inversion', async () => {
    const f = await setup(),
      i = await f.custom('Concurrent writer'),
      s = await f.session(i.id);
    const snapshot = await prepareEmployeeInstanceSnapshot(
      f.a.context,
      s.id,
      f.assignment.id,
      i.source.employeeVersionId,
    );
    const locked = gate(),
      proceed = gate(),
      readerReady = gate();
    let readerPid = 0;
    const admission = fixture.db.begin(async (tx) => {
      await lockEmployeeInstanceAdmissionIdentity(tx, f.a.context);
      locked.resolve();
      await proceed.promise;
      await assertEmployeeInstanceAdmission(tx, f.a.context, s.id, snapshot);
    });
    void admission.catch(() => undefined);
    await locked.promise;
    const workbench = fixture.db.begin(async (tx) => {
      readerPid = (await tx`select pg_backend_pid() pid`)[0]!.pid;
      readerReady.resolve();
      await assertWorkbenchSession(tx, f.a.context, s.id, true);
    });
    void workbench.catch(() => undefined);
    try {
      await readerReady.promise;
      await waitingOnLock(readerPid);
    } finally {
      proceed.resolve();
    }
    expect(
      (await Promise.allSettled([admission, workbench])).map((r) => r.status),
    ).toEqual(['fulfilled', 'fulfilled']);
  });
  it('permits publication FK checks while admission waits on its assignment', async () => {
    const f = await setup(),
      i = await f.custom('Publishing'),
      s = await f.session(i.id);
    const snapshot = await prepareEmployeeInstanceSnapshot(
      f.a.context,
      s.id,
      f.assignment.id,
      i.source.employeeVersionId,
    );
    const locked = gate(),
      publish = gate(),
      admissionReady = gate();
    let admissionPid = 0;
    const publication = fixture.db.begin(async (tx) => {
      // The same assignment/skill-binding sequence used by materialization.
      await tx`select id from allrice_employee_assignments where id=${f.assignment.id} for no key update`;
      locked.resolve();
      await publish.promise;
      const [binding] =
        await tx`delete from allrice_employee_dsh_skill_bindings where employee_id=${f.assignment.employeeId} returning *`;
      if (!binding) throw Error('fixture_binding_missing');
      await tx`insert into allrice_employee_dsh_skill_bindings(organization_id,workspace_id,employee_id,skill_id,bound_by)
        values(${binding.organization_id},${binding.workspace_id},${binding.employee_id},${binding.skill_id},${f.a.user.id})`;
    });
    void publication.catch(() => undefined);
    await locked.promise;
    const admission = fixture.db.begin(async (tx) => {
      admissionPid = (await tx`select pg_backend_pid() pid`)[0]!.pid;
      await lockEmployeeInstanceAdmissionIdentity(tx, f.a.context);
      admissionReady.resolve();
      await assertEmployeeInstanceAdmission(tx, f.a.context, s.id, snapshot);
    });
    void admission.catch(() => undefined);
    try {
      await admissionReady.promise;
      await waitingOnLock(admissionPid);
    } finally {
      publish.resolve();
    }
    expect(
      (await Promise.allSettled([publication, admission])).map((r) => r.status),
    ).toEqual(['fulfilled', 'fulfilled']);
  });
  it('reads a stored legacy Run without adding instance data or rewriting its frozen JSON', async () => {
    vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
    const f = await createRunAuthorityFixture(fixture.db, {
      memberRole: 'member',
    });
    const before = (
      await fixture.db`select execution_snapshot::text snapshot,prompt_snapshot::text prompt from allrice_employee_runs where run_id=${f.rootRunId}`
    )[0]!;
    expect(JSON.parse(before.snapshot)).not.toHaveProperty('instance');
    await ensureGeneralEmployeeInstance(fixture.db, f.assignment);
    const { getChatSessionHistory } = await import('../workspace/service.ts');
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    const history = await getChatSessionHistory(
      context,
      f.workspace,
      f.session,
    );
    expect(history.session.employeeInstanceId).toBe(f.assignment);
    expect(
      (
        await fixture.db`select execution_snapshot::text snapshot,prompt_snapshot::text prompt from allrice_employee_runs where run_id=${f.rootRunId}`
      )[0],
    ).toEqual(before);
  });
  it('keeps an existing native assistant root canceled after the archived instance is restored', async () => {
    vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
    const f = await createRunAuthorityFixture(fixture.db, {
      memberRole: 'member',
    });
    await ensureGeneralEmployeeInstance(fixture.db, f.assignment);
    const context = await authenticateSession(
      (await createSession(f.user)).token,
      { organizationId: f.org, workspaceId: f.workspace },
    );
    if (!context) throw Error('fixture_login');
    const input = {
      workspaceId: f.workspace,
      requestId: randomUUID(),
      expectedRevision: 1,
      operation: 'archive',
    };
    await changeEmployeeInstanceLifecycle(context, f.assignment, input);
    const [cutoff] =
      await fixture.db`select cancel_request_id,cancel_requested_at from allrice_runtime_roots where root_run_id=${f.rootRunId}`;
    expect(cutoff!.cancel_request_id).not.toBeNull();
    const [drain] =
      await fixture.db`select drain_reason,drain_deadline_at from allrice_jobs where run_id=${f.rootRunId}`;
    expect(drain?.drain_reason).toBe('cancel');
    expect(drain?.drain_deadline_at).toBeInstanceOf(Date);
    await changeEmployeeInstanceLifecycle(context, f.assignment, {
      ...input,
      requestId: randomUUID(),
      expectedRevision: 2,
      operation: 'restore',
      sourceRevision: 1,
    });
    expect(
      (
        await fixture.db`select cancel_request_id,cancel_requested_at from allrice_runtime_roots where root_run_id=${f.rootRunId}`
      )[0],
    ).toEqual(cutoff);
    expect(
      await heartbeatJob(
        f.worker.workerId,
        f.worker.jobId,
        f.worker.leaseToken,
        60000,
      ),
    ).toMatchObject({
      active: false,
      canceled: true,
      draining: true,
      drainDeadlineAt: drain!.drain_deadline_at.toISOString(),
    });
  });
  it('maps legacy Sessions to their original default, labels unprovable provenance honestly, and leaves old Run JSON intact', async () => {
    const f = await setup();
    const s = await f.session(f.assignment.id);
    await fixture.db`update allrice_chat_sessions set employee_instance_id=null where id=${s.id}`;
    await fixture.db`delete from allrice_employee_version_sources where employee_version_id=${f.assignment.currentVersion.id}`;
    const snapshot = await prepareEmployeeInstanceSnapshot(
      f.a.context,
      s.id,
      f.assignment.id,
      f.assignment.currentVersion.id,
    );
    expect(snapshot.id).toBe(f.assignment.id);
    expect(snapshot.source).toEqual({
      kind: 'tenant_version',
      employeeVersionId: f.assignment.currentVersion.id,
    });
    expect(
      (await listChatSessions(f.a.context, f.a.workspaceId)).sessions[0]!
        .employeeInstanceId,
    ).toBe(f.assignment.id);
    expect(
      (
        await fixture.db`select employee_instance_id from allrice_chat_sessions where id=${s.id}`
      )[0]!.employee_instance_id,
    ).toBeNull();
  });
});
