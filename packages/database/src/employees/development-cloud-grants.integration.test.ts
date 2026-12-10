import { randomUUID } from 'node:crypto';
import {
  BrowserProfileSchema,
  vocationalManagedTools,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../core/client.ts';
import {
  installBrowserControlGrant,
  revokeBrowserControlGrant,
} from '../browser-control.ts';
import { dEntryReleasePolicyKey } from '../d-entry-release-policy.ts';
import { authenticateSession, createSession } from '../identity.ts';
import { authorizeFixturePlatformAdministrator } from '../platform-authority.fixture.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import {
  recordManagedCloudEnvironment,
  synchronizeTenantMembershipAccess,
} from '../tenant-employee-access.ts';
import { prepareTenantCloudGrants } from './development-cloud-grants.ts';
import { createEmployeeInstance } from './employee-instances.ts';
import { manageOfficialVocationalSkill } from './vocational-skill-state.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

const managedBrowserProfile = BrowserProfileSchema.parse({
  version: 1,
  network: 'public_https',
  origins: [],
  allowUploads: true,
  allowDownloads: true,
  allowHumanCredentials: true,
});

const browserResearchSkillId = 'f23bc35e-2c1b-4aca-89e3-f6ca8e2b37e8';

suite('4.2 custom employee cloud browser grants against PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const releasedSelections: { organizationId: string; personId: string }[] = [];

  beforeAll(async () => {
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
    await isolated.db`
      insert into allrice_settings(scope_type,key,value)
      values ('system','d_entry_account_cutover',${isolated.db.json({
        state: 'new-open',
        cutoverId: randomUUID(),
        generation: '42',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
        activation: 'b'.repeat(64),
      })})
      on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
  }, 120_000);

  afterAll(async () => {
    try {
      await isolated?.close();
    } finally {
      vi.restoreAllMocks();
    }
  }, 30_000);

  async function releasePerson(organizationId: string, personId: string) {
    releasedSelections.push({ organizationId, personId });
    await isolated.db`
      insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${isolated.db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: releasedSelections,
      })})
      on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
  }

  async function createCustomEmployeeSetup(options?: {
    withManagedTarget?: boolean;
  }) {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    await releasePerson(f.org, f.user);
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    let targetId: string | null = null;
    if (options?.withManagedTarget !== false) {
      targetId = randomUUID();
      await db`
        insert into allrice_execution_targets
          (id,organization_id,workspace_id,target_key,kind,label,state,capabilities,concurrency_limit,timeout_seconds,last_heartbeat_at,metadata)
        values (
          ${targetId},${f.org},${f.workspace},'allrice.cloud.browser','cloud_sandbox','云端浏览器','online',
          ${db.json(['browser.navigate', 'artifacts.write'])},2,300,clock_timestamp(),
          ${db.json({
            managedBy: 'allrice',
            healthManaged: true,
            browserProfile: managedBrowserProfile,
          })}
        )`;
    }
    return { ...f, context, targetId };
  }

  it('auto-issues browser grants for 4.2 kind="custom" employees and never restores revoked or paused grants', async () => {
    const { db } = isolated;
    const f = await createCustomEmployeeSetup({ withManagedTarget: false });

    // Create a 4.2 custom employee before any managed browser target exists.
    const employee = await createEmployeeInstance(f.context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '小明哥' },
    });
    expect(employee.kind).toBe('custom');
    expect(
      await db`select id from allrice_browser_control_grants where owner_id=${f.user}`,
    ).toHaveLength(0);

    // Worker reports healthy managed cloud browser -> 4.2-only workspace (zero
    // platform assignments) receives target, policy defaults, and custom user's grant.
    await recordManagedCloudEnvironment(
      {
        workerId: randomUUID(),
        browser: {
          available: true,
          profile: managedBrowserProfile,
          reason: null,
        },
        compute: {
          available: false,
          profile: null,
          reason: 'platform_cloud_paused',
        },
      },
      db,
    );

    const grants = await db<
      {
        id: string;
        version: number;
        enabled: boolean;
        revoked_at: Date | null;
        transport: string;
        profile: { network: string };
      }[]
    >`
      select id,version,enabled,revoked_at,transport,profile
      from allrice_browser_control_grants
      where organization_id=${f.org} and workspace_id=${f.workspace} and owner_id=${f.user}`;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      enabled: true,
      revoked_at: null,
      transport: 'cloud',
      profile: { network: 'public_https' },
    });

    // Explicit revocation must NEVER be undone by repeated preparation, new
    // custom employee creation, or re-enabling browser-research.
    await authorizeFixturePlatformAdministrator(db, f.user);
    await revokeBrowserControlGrant(f.context, grants[0]!.id, db, {
      organizationId: f.org,
      workspaceId: f.workspace,
      subjectId: f.user,
      issuer: f.context,
      reason: 'user_or_admin_revoked',
      expectedVersion: grants[0]!.version,
    });
    await db.begin((tx) =>
      prepareTenantCloudGrants(tx, {
        organizationId: f.org,
        workspaceId: f.workspace,
        personIds: [f.user],
      }),
    );
    await createEmployeeInstance(f.context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '小红妹' },
    });
    const afterRevoke = await db<
      { id: string; enabled: boolean; revoked_at: Date | null }[]
    >`
      select id,enabled,revoked_at from allrice_browser_control_grants
      where organization_id=${f.org} and workspace_id=${f.workspace} and owner_id=${f.user}`;
    expect(afterRevoke).toHaveLength(1);
    expect(afterRevoke[0]!.enabled).toBe(false);
    expect(afterRevoke[0]!.revoked_at).not.toBeNull();

    // A second active member with a paused (enabled=false, revoked_at=null) grant
    // must likewise never have their grant restored or duplicated.
    const pausedUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${pausedUser},${`${pausedUser}@example.test`},'Paused Member','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${pausedUser},'member',true)`;
    await releasePerson(f.org, pausedUser);
    const pausedLogin = await createSession(pausedUser);
    const pausedCtx = await authenticateSession(pausedLogin.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    const [target] = await db<{ id: string }[]>`
      select id from allrice_execution_targets
      where organization_id=${f.org} and workspace_id=${f.workspace} and target_key='allrice.cloud.browser'`;
    const pausedGrantId = randomUUID();
    await db`
      insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled,revoked_at)
      values(${pausedGrantId},${f.org},${f.workspace},${pausedUser},${target!.id},1,${db.json(managedBrowserProfile)},false,null)`;
    await createEmployeeInstance(pausedCtx!, {
      expectedOwnerId: pausedUser,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '小灰' },
    });
    expect(
      await db`select id,enabled,revoked_at from allrice_browser_control_grants where owner_id=${pausedUser}`,
    ).toEqual([{ id: pausedGrantId, enabled: false, revoked_at: null }]);

    // Cold-start brand-new 4.2-only workspace: recent Worker health metadata
    // already exists -> first createEmployeeInstance bootstraps target, policy
    // defaults, and browser grant immediately without waiting 60s for a tick.
    const fresh = await createCustomEmployeeSetup({ withManagedTarget: false });
    await db`
      delete from allrice_runtime_policy_controls
      where organization_id=${fresh.org} and workspace_id=${fresh.workspace}`;
    await createEmployeeInstance(fresh.context, {
      expectedOwnerId: fresh.user,
      workspaceId: fresh.workspace,
      requestId: randomUUID(),
      profile: { name: '冷启动新员工' },
    });
    expect(
      await db`
        select target_key,state from allrice_execution_targets
        where organization_id=${fresh.org} and workspace_id=${fresh.workspace}
          and target_key='allrice.cloud.browser'`,
    ).toEqual([{ target_key: 'allrice.cloud.browser', state: 'online' }]);
    const [freshPolicy] = await db<
      { controls: { rules: { action: string }[] } }[]
    >`
      select controls from allrice_runtime_policy_controls
      where organization_id=${fresh.org} and workspace_id=${fresh.workspace}`;
    expect(
      (freshPolicy?.controls.rules ?? []).map(({ action }) => action),
    ).toEqual(
      expect.arrayContaining(['cloud.browser.act', 'cloud.browser.observe']),
    );
    expect(
      await db`
        select enabled,revoked_at,profile->>'network' as network
        from allrice_browser_control_grants
        where organization_id=${fresh.org} and workspace_id=${fresh.workspace} and owner_id=${fresh.user}`,
    ).toEqual([{ enabled: true, revoked_at: null, network: 'public_https' }]);

    // Cold-start Scenario A (P2-1): member joins workspace BEFORE creating any
    // employee -> synchronizeTenantMembershipAccess creates the browser target
    // while runtime policy controls are still empty -> first custom employee
    // creation immediately populates cloud.browser.act & cloud.browser.observe
    // policy rules alongside the browser grant (zero 60s wait).
    const preTarget = await createCustomEmployeeSetup({
      withManagedTarget: false,
    });
    await db`
      delete from allrice_runtime_policy_controls
      where organization_id=${preTarget.org} and workspace_id=${preTarget.workspace}`;
    await db.begin((tx) =>
      synchronizeTenantMembershipAccess(tx, {
        organizationId: preTarget.org,
        workspaceId: preTarget.workspace,
        personIds: [preTarget.user],
      }),
    );
    expect(
      await db`
        select target_key,state from allrice_execution_targets
        where organization_id=${preTarget.org} and workspace_id=${preTarget.workspace}
          and target_key='allrice.cloud.browser'`,
    ).toEqual([{ target_key: 'allrice.cloud.browser', state: 'online' }]);
    expect(
      await db`
        select version from allrice_runtime_policy_controls
        where organization_id=${preTarget.org} and workspace_id=${preTarget.workspace}`,
    ).toHaveLength(0);
    await createEmployeeInstance(preTarget.context, {
      expectedOwnerId: preTarget.user,
      workspaceId: preTarget.workspace,
      requestId: randomUUID(),
      profile: { name: '先建目标后建员' },
    });
    const [policyRow] = await db<
      { controls: { rules: { action: string }[] } }[]
    >`
      select controls from allrice_runtime_policy_controls
      where organization_id=${preTarget.org} and workspace_id=${preTarget.workspace}`;
    const policyActions = (policyRow?.controls.rules ?? []).map(
      ({ action }) => action,
    );
    expect(policyActions).toEqual(
      expect.arrayContaining(['cloud.browser.act', 'cloud.browser.observe']),
    );
    expect(
      await db`
        select enabled,revoked_at,profile->>'network' as network
        from allrice_browser_control_grants
        where organization_id=${preTarget.org} and workspace_id=${preTarget.workspace} and owner_id=${preTarget.user}`,
    ).toEqual([{ enabled: true, revoked_at: null, network: 'public_https' }]);
  });

  it('respects membership role, disabled browser-research skill, explicit restricted grants, and re-enables cleanly', async () => {
    const { db } = isolated;
    const f = await createCustomEmployeeSetup({ withManagedTarget: true });

    // Disable preinstalled browser-research BEFORE creating the custom employee.
    await db`
      insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values('user',${f.user},${`vocational-skill-v1:${f.org}`},${db.json({
        [browserResearchSkillId]: {
          revision: 1,
          installed: true,
          defaultEnabled: false,
          installationRevision: 1,
          employees: {},
        },
      })},${f.user})`;

    const employee = await createEmployeeInstance(f.context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '无浏览器员工' },
    });
    expect(
      await db`select id from allrice_browser_control_grants where owner_id=${f.user}`,
    ).toHaveLength(0);

    // Enabling browser-research on the custom employee immediately issues the grant.
    await manageOfficialVocationalSkill(
      f.context,
      {
        source: 'official',
        workspaceId: f.workspace,
        installationId: browserResearchSkillId,
        requestId: randomUUID(),
        expectedRevision: 1,
        operation: 'enable',
        instanceId: employee.id,
      },
      async () => {},
      vocationalManagedTools,
    );
    expect(
      await db`select id,enabled from allrice_browser_control_grants where owner_id=${f.user}`,
    ).toEqual([expect.objectContaining({ enabled: true })]);

    // Explicit restricted grant must NEVER be widened to public_https, even
    // when the same user holds BOTH a published platform employee with
    // browser.workspace AND a 4.2 custom employee!
    const restrictedUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${restrictedUser},${`${restrictedUser}@example.test`},'Restricted Member','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${restrictedUser},'member',true)`;
    await releasePerson(f.org, restrictedUser);
    const platformEmpId = randomUUID();
    const platformRevId = randomUUID();
    const tenantEmpId = randomUUID();
    const tenantVerId = randomUUID();
    await db`
      insert into allrice_platform_employees(id,employee_key,name,description,status)
      values(${platformEmpId},${`plat-browser-${platformEmpId.slice(0, 8)}`},'平台浏览器员工','含浏览器能力','published')`;
    await db`
      insert into allrice_platform_employee_revisions(id,employee_id,revision,status,definition,runtime_profile,checksum)
      values(${platformRevId},${platformEmpId},1,'published',${db.json({ name: '平台浏览器员工' })},${db.json({ toolNames: ['browser.workspace'] })},${`sha256:${'1'.repeat(64)}`})`;
    await db`
      insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
      values(${tenantEmpId},${f.org},${f.workspace},${`tenant-browser-${tenantEmpId.slice(0, 8)}`},'平台浏览器员工')`;
    await db`
      insert into allrice_employee_versions
        (id,organization_id,workspace_id,employee_id,version,name,description,model,system_prompt,capabilities,manifest,provider_snapshot,skill_version_ids,config_checksum)
      values(
        ${tenantVerId},${f.org},${f.workspace},${tenantEmpId},1,'平台浏览器员工','desc','model','prompt',
        ${db.json(['browser.workspace'])},
        ${db.json({ capabilityBindings: { toolNames: ['browser.workspace'] } })},
        ${db.json({ model: 'model' })},${db.json([])},${`sha256:${'2'.repeat(64)}`}
      )`;
    await db`
      insert into allrice_platform_employee_tenant_assignments
        (employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id,active)
      values(${platformEmpId},${platformRevId},${f.org},${f.workspace},${tenantEmpId},${tenantVerId},true)`;
    await db`
      insert into allrice_employee_assignments
        (organization_id,workspace_id,employee_id,employee_version_id,user_id,active)
      values(${f.org},${f.workspace},${tenantEmpId},${tenantVerId},${restrictedUser},true)`;

    const restrictedProfile = BrowserProfileSchema.parse({
      version: 1,
      origins: ['https://allowed.example.com'],
    });
    await authorizeFixturePlatformAdministrator(db, f.user);
    const installed = await installBrowserControlGrant(
      f.context,
      {
        targetId: f.targetId!,
        ownerId: restrictedUser,
        profile: restrictedProfile,
        enabled: true,
      },
      db,
      {
        organizationId: f.org,
        workspaceId: f.workspace,
        subjectId: restrictedUser,
        issuer: f.context,
        reason: 'explicit_restricted_origins',
      },
    );
    const restrictedLogin = await createSession(restrictedUser);
    const restrictedCtx = await authenticateSession(restrictedLogin.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    await createEmployeeInstance(restrictedCtx!, {
      expectedOwnerId: restrictedUser,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '受限浏览器员工' },
    });
    await db.begin((tx) =>
      prepareTenantCloudGrants(tx, {
        organizationId: f.org,
        workspaceId: f.workspace,
        personIds: [restrictedUser],
      }),
    );
    expect(
      await db`select id,profile->>'network' as network,profile->'origins' as origins from allrice_browser_control_grants where owner_id=${restrictedUser}`,
    ).toEqual([
      {
        id: installed.id,
        network: null,
        origins: ['https://allowed.example.com'],
      },
    ]);

    // Non-procedure / non-UUID scene references must never trigger PG 22P02
    // or falsely shadow browser-research.
    const edgeUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${edgeUser},${`${edgeUser}@example.test`},'Edge Member','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${edgeUser},'member',true)`;
    await releasePerson(f.org, edgeUser);
    const edgeLogin = await createSession(edgeUser);
    const edgeCtx = await authenticateSession(edgeLogin.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    await db`update allrice_execution_targets set state='degraded' where id=${f.targetId!}`;
    const edgeEmp = await createEmployeeInstance(edgeCtx!, {
      expectedOwnerId: edgeUser,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '非UUID引用测试员工' },
    });
    const setId = randomUUID();
    const revId = randomUUID();
    const [edgeAssignment] = await db<{ employee_id: string }[]>`
      select employee_id from allrice_employee_assignments where id=${edgeEmp.assignmentId}`;
    await db`
      insert into allrice_employee_content_sets
        (id,organization_id,workspace_id,employee_id,owner_id,instance_id,scope,created_by)
      values(${setId},${f.org},${f.workspace},${edgeAssignment!.employee_id},${edgeUser},${edgeEmp.id},'personal',${edgeUser})`;
    await db`
      insert into allrice_employee_content_revisions
        (id,set_id,number,manifest,digest,change_summary,created_by)
      values(
        ${revId},${setId},1,
        ${db.json({
          schemaVersion: 1,
          common: [],
          declaredConflicts: [],
          scenes: [
            {
              id: randomUUID(),
              name: 'non-procedure-scene',
              appliesWhen: 'test',
              references: [
                {
                  sourceKind: 'knowledge',
                  contentId: 'not-a-uuid',
                  revisionId: 'also-not-a-uuid',
                  digest: 'sha256:0',
                },
              ],
            },
          ],
        })},
        ${`sha256:${'4'.repeat(64)}`},'test',${edgeUser}
      )`;
    await db`
      update allrice_employee_content_sets
      set revision=1,candidate_revision_id=${revId},active_revision_id=${revId}
      where id=${setId}`;
    await db`update allrice_execution_targets set state='online' where id=${f.targetId!}`;
    await db.begin((tx) =>
      prepareTenantCloudGrants(tx, {
        organizationId: f.org.toUpperCase(),
        workspaceId: f.workspace.toUpperCase(),
        personIds: [edgeUser],
        kinds: ['browser'],
      }),
    );
    expect(
      await db`select enabled from allrice_browser_control_grants where owner_id=${edgeUser}`,
    ).toEqual([{ enabled: true }]);

    // Viewer role never receives cloud browser grants.
    const viewerUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${viewerUser},${`${viewerUser}@example.test`},'Viewer','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${viewerUser},'viewer',true)`;
    await db.begin((tx) =>
      prepareTenantCloudGrants(tx, {
        organizationId: f.org,
        workspaceId: f.workspace,
        personIds: [viewerUser],
      }),
    );
    expect(
      await db`select id from allrice_browser_control_grants where owner_id=${viewerUser}`,
    ).toHaveLength(0);
  });

  it('is concurrency-safe (zero 40P01/23505) and executes O(1) SQL across 0 / 1 / 8 / 50 custom-employee members', async () => {
    const { db } = isolated;
    // Clear recent Worker environment metadata seeded by Test 1 so this test
    // measures cold batch grant issuance across 0 / 1 / 8 / 50 members cleanly.
    await db`delete from allrice_runtime_metadata where starts_with(key,'managed-cloud-environments:')`;
    const f = await createCustomEmployeeSetup({ withManagedTarget: false });

    // Seed 59 active 4.2 custom-employee members (1 + 8 + 50) + 1 non-employee
    // member (0 eligible) before bringing the managed browser target online.
    const emptyUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${emptyUser},${`${emptyUser}@example.test`},'No Employee Member','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${emptyUser},'member',true)`;

    const memberIds: string[] = [f.user];
    await createEmployeeInstance(f.context, {
      expectedOwnerId: f.user,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '成员0' },
    });
    for (let i = 1; i < 59; i++) {
      const uid = randomUUID();
      const empId = randomUUID();
      const verId = randomUUID();
      const instId = randomUUID();
      memberIds.push(uid);
      await db`insert into allrice_users(id,email,display_name,password_hash,status)
        values(${uid},${`${uid}@example.test`},${`Member ${i}`},'not-login','active')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
        values(${f.org},${f.workspace},${uid},'member',true)`;
      await db`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
        values(${empId},${f.org},${f.workspace},${`personal-${empId}`},'自定义员工')`;
      await db`
        insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,description,model,system_prompt,capabilities,manifest,provider_snapshot,skill_version_ids,config_checksum)
        values(
          ${verId},${f.org},${f.workspace},${empId},1,'自定义员工','desc','model','prompt',
          ${db.json([])},${db.json({ key: `personal-${empId}` })},${db.json({ model: 'model' })},${db.json([])},${`sha256:${'3'.repeat(64)}`}
        )`;
      await db`
        insert into allrice_employee_assignments
          (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default,active,assigned_by)
        values(${instId},${f.org},${f.workspace},${empId},${verId},${uid},false,true,${uid})`;
      await db`
        insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,profile,creation_request_id,creation_input)
        values(${instId},${f.org},${f.workspace},${uid},${instId},'custom',${verId},${db.json({ name: `成员${i}` })},${randomUUID()},${db.json({ workspaceId: f.workspace })})`;
    }

    const targetId = randomUUID();
    await db`
      insert into allrice_execution_targets
        (id,organization_id,workspace_id,target_key,kind,label,state,capabilities,concurrency_limit,timeout_seconds,last_heartbeat_at,metadata)
      values (
        ${targetId},${f.org},${f.workspace},'allrice.cloud.browser','cloud_sandbox','云端浏览器','online',
        ${db.json(['browser.navigate', 'artifacts.write'])},2,300,clock_timestamp(),
        ${db.json({ managedBy: 'allrice', browserProfile: managedBrowserProfile })}
      )`;

    // Measure executed SQL statement count & elapsed time for 0 / 1 / 8 / 50 users.
    async function measureBatch(personIds: readonly string[]) {
      let queries = 0;
      const started = performance.now();
      await db.begin(async (tx) => {
        const counted = new Proxy(tx, {
          apply(target, thisArg, argArray) {
            const result = Reflect.apply(target, thisArg, argArray) as {
              then?: (...args: unknown[]) => unknown;
            } | null;
            if (result && typeof result.then === 'function') {
              const originalThen = result.then.bind(result);
              let countedOnce = false;
              result.then = (...args: unknown[]) => {
                if (!countedOnce) {
                  countedOnce = true;
                  queries++;
                }
                return originalThen(...args);
              };
            }
            return result;
          },
        });
        await prepareTenantCloudGrants(counted, {
          organizationId: f.org,
          workspaceId: f.workspace,
          personIds,
          kinds: ['browser'],
        });
      });
      return { queries, elapsedMs: Math.round(performance.now() - started) };
    }

    const zero = await measureBatch([emptyUser]);
    const one = await measureBatch(memberIds.slice(0, 1));
    const eight = await measureBatch(memberIds.slice(1, 9));
    const fifty = await measureBatch(memberIds.slice(9, 59));
    console.info('O(1) cloud browser grant preparation budget', {
      zero,
      one,
      eight,
      fifty,
    });
    expect(zero.queries).toBeLessThanOrEqual(one.queries);
    expect(one.queries).toBeGreaterThan(0);
    expect(one.queries).toBeLessThanOrEqual(12);
    expect(eight.queries).toBe(one.queries);
    expect(fifty.queries).toBe(one.queries);
    expect(
      await db`
        select owner_id from allrice_browser_control_grants
        where organization_id=${f.org} and workspace_id=${f.workspace}`,
    ).toHaveLength(59);

    // Concurrent race 1: 6 parallel prepareTenantCloudGrants + uppercase UUID
    // -> zero 23505, single grant + single audit row.
    const raceUser = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash,status)
      values(${raceUser},${`${raceUser}@example.test`},'Race Member','not-login','active')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active)
      values(${f.org},${f.workspace},${raceUser},'member',true)`;
    await releasePerson(f.org, raceUser);
    const raceLogin = await createSession(raceUser);
    const raceCtx = await authenticateSession(raceLogin.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    await db`update allrice_execution_targets set state='degraded' where id=${targetId}`;
    const raceEmp = await createEmployeeInstance(raceCtx!, {
      expectedOwnerId: raceUser,
      workspaceId: f.workspace,
      requestId: randomUUID(),
      profile: { name: '并发员工' },
    });
    await db`update allrice_execution_targets set state='online' where id=${targetId}`;

    await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        db.begin((tx) =>
          prepareTenantCloudGrants(tx, {
            organizationId: idx % 2 === 0 ? f.org : f.org.toUpperCase(),
            workspaceId:
              idx % 2 === 0 ? f.workspace : f.workspace.toUpperCase(),
            personIds: [raceUser],
            kinds: ['browser'],
          }),
        ),
      ),
    );

    const [raceGrant] = await db<{ id: string; version: number }[]>`
      select id,version from allrice_browser_control_grants where owner_id=${raceUser}`;
    expect(raceGrant).toBeDefined();
    expect(
      await db`select id from allrice_browser_control_grants where owner_id=${raceUser}`,
    ).toHaveLength(1);
    expect(
      await db`select id,reason from allrice_audit_events where organization_id=${f.org} and workspace_id=${f.workspace} and action='tenant.cloud.prepared' and metadata->>'ownerId'=${raceUser}`,
    ).toHaveLength(1);

    // Concurrent race 2 (P0-1 + P2-1): manageOfficialVocationalSkill(enable),
    // prepareTenantCloudGrants, and revokeBrowserControlGrant racing across
    // connections -> zero 40P01 deadlocks and revoked grant never resurrected.
    await db`
      insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values('user',${raceUser},${`vocational-skill-v1:${f.org}`},${db.json({
        [browserResearchSkillId]: {
          revision: 1,
          installed: true,
          defaultEnabled: false,
          installationRevision: 1,
          employees: {},
        },
      })},${raceUser})`;
    await authorizeFixturePlatformAdministrator(db, f.user);
    await Promise.all([
      revokeBrowserControlGrant(f.context, raceGrant!.id, db, {
        organizationId: f.org,
        workspaceId: f.workspace,
        subjectId: raceUser,
        issuer: f.context,
        reason: 'concurrent_admin_revoke',
        expectedVersion: raceGrant!.version,
      }),
      manageOfficialVocationalSkill(
        raceCtx!,
        {
          source: 'official',
          workspaceId: f.workspace,
          installationId: browserResearchSkillId,
          requestId: randomUUID(),
          expectedRevision: 1,
          operation: 'enable',
          instanceId: raceEmp.id,
        },
        async () => {},
        vocationalManagedTools,
      ),
      db.begin((tx) =>
        prepareTenantCloudGrants(tx, {
          organizationId: f.org,
          workspaceId: f.workspace,
          personIds: [raceUser],
          kinds: ['browser'],
        }),
      ),
    ]);
    expect(
      await db`select id,enabled,revoked_at is not null as revoked from allrice_browser_control_grants where owner_id=${raceUser}`,
    ).toEqual([{ id: raceGrant!.id, enabled: false, revoked: true }]);
  }, 60_000);
});
